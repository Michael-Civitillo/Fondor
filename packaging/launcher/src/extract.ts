import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { inflateSync, Unzip, UnzipPassThrough, type UnzipDecoderConstructor } from "fflate";
import { errorCode, fsyncDirSync, retrySync, sleepSync, TRANSIENT_CODES } from "./fsutil.ts";
import { isProcessAlive } from "./instance.ts";

/**
 * Unpacking the bundled application.
 *
 * The payload is extracted once per version into its own directory and marked
 * complete only after every file has landed, so an interrupted or
 * antivirus-blocked extraction can never be mistaken for a good one: a
 * half-written directory stays as `.tmp-<pid>` and is thrown away.
 *
 * Callers hold the application folder's lock (lock.ts) around everything
 * here, so two launches never unpack or delete at the same time. The rules
 * below hold even without it, because an older launcher does not take the
 * lock:
 *
 *   - Only names this launcher creates are ever deleted: `<version>-<hash12>`
 *     folders that carry the completion marker, `<that>.tmp-<pid>` folders
 *     whose process is gone, and `<that>.del-<pid>-<hex>` folders, which are
 *     copies already on their way out. A version with a `<that>.run-<pid>`
 *     file beside it, whose process is there, is in use by another copy of
 *     the program (one with a data folder of its own) and is left alone.
 *     In portable mode, or with --root, the
 *     application folder can sit among the person's own files; nothing else
 *     there is touched.
 *   - A marked folder is replaced only when it has been found damaged, and
 *     never deleted in place: it is first renamed to a `.del-` name, so a
 *     deletion that stops half-way leaves something recognisably ours rather
 *     than an unmarked folder nobody may remove.
 */

export const MARKER = ".complete";

const VERSION_DIR = String.raw`\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?-[0-9a-f]{12}`;
const VERSION_DIR_RE = new RegExp(`^${VERSION_DIR}$`);
const TMP_DIR_RE = new RegExp(`^${VERSION_DIR}\\.tmp-(\\d+)$`);
const DEL_DIR_RE = new RegExp(`^${VERSION_DIR}\\.del-\\d+-[0-9a-f]+$`);
const RUN_FILE_RE = new RegExp(`^(${VERSION_DIR})\\.run-(\\d+)$`);

/** How long the final rename may wait out Windows antivirus or indexing. */
export const FINAL_RENAME_RETRY_MS = 30_000;
/**
 * How long a folder that must go (a damaged copy, --reset-app-cache) may wait
 * to be moved aside. Routine clean-up just tries again on the next start.
 */
export const DISCARD_RETRY_MS = 10_000;

export type OwnName =
  | { kind: "version" }
  | { kind: "tmp"; pid: number }
  | { kind: "del" }
  | null;

/** What a folder name in the application folder is, if it is one of ours. */
export function classifyName(name: string): OwnName {
  if (VERSION_DIR_RE.test(name)) return { kind: "version" };
  const tmp = TMP_DIR_RE.exec(name);
  if (tmp) return { kind: "tmp", pid: Number(tmp[1]) };
  if (DEL_DIR_RE.test(name)) return { kind: "del" };
  return null;
}

export function payloadHash(payload: Uint8Array): string {
  return crypto.createHash("sha256").update(payload).digest("hex");
}

export interface ExtractResult {
  appDir: string;
  /** False when a completed extraction of this exact payload already existed. */
  extracted: boolean;
  fileCount: number;
  elapsedMs: number;
}

export function isExtracted(appDir: string): boolean {
  return fs.existsSync(path.join(appDir, MARKER));
}

/**
 * Move one of our folders out of the way and delete it. The rename is what
 * makes it safe: either the whole folder now has a name that says it is being
 * discarded, or nothing happened. Returns false when it could not be moved
 * (a file in it held open, typically), in which case it is left as it was.
 */
export function discardDir(dir: string, renameRetryMs = 2000): boolean {
  const aside = `${dir}.del-${process.pid}-${crypto.randomBytes(3).toString("hex")}`;
  try {
    retrySync(() => fs.renameSync(dir, aside), { totalMs: renameRetryMs });
  } catch (e) {
    if (errorCode(e) === "ENOENT") return true;
    return false;
  }
  try {
    fs.rmSync(aside, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    // Left under its .del- name; the next prune takes it.
  }
  return true;
}

export interface ExtractOptions {
  /** How long the final rename may keep retrying. */
  renameRetryMs?: number;
}

/**
 * Put `tmpDir` in place as `appDir`. Returns false when a complete copy
 * appeared there first, which is then used instead.
 */
function moveIntoPlace(tmpDir: string, appDir: string, renameRetryMs: number): boolean {
  const giveUpAt = Date.now() + renameRetryMs;
  let delay = 100;
  for (;;) {
    if (isExtracted(appDir)) {
      // Never replace a complete copy: another launch finished first.
      fs.rmSync(tmpDir, { recursive: true, force: true });
      return false;
    }
    // A folder with the final name but no marker: what an interrupted rename
    // or a damaged copy leaves. It has this payload's exact name, so it is ours.
    if (fs.existsSync(appDir) && !discardDir(appDir) && Date.now() >= giveUpAt) {
      throw new Error(`could not move the incomplete copy at ${appDir} out of the way`);
    }
    try {
      fs.renameSync(tmpDir, appDir);
      fsyncDirSync(path.dirname(appDir));
      return true;
    } catch (e) {
      const code = errorCode(e);
      if (!TRANSIENT_CODES.has(code) && code !== "EEXIST") throw e;
      if (Date.now() >= giveUpAt) throw e;
      sleepSync(delay);
      delay = Math.min(delay * 2, 2000);
    }
  }
}

/** Where the shared buffer starts; it grows to fit the largest file. */
const SHARED_BUFFER_BYTES = 1024 * 1024;

/**
 * Decompression for the unpack below, with every file written into the same
 * buffer.
 *
 * The obvious ways to unpack both cost memory that outlives the unpack.
 * Unzipping the archive in one call hands back every file at once, the whole
 * application at about 25 MB. Decompressing file by file into buffers of
 * their own makes still more of them, two thousand in half a second, and the
 * memory they are freed into is not handed back to the system: measured, a
 * first run then sat about 50 MB higher than any later start for as long as
 * it ran. One buffer that every file passes through leaves nothing behind.
 *
 * The buffer is only good until the next file is decompressed, so whoever
 * receives it has to be done with it by then. `fail` is told about a file
 * that does not come out at the size the archive gives for it.
 */
function sharedBufferInflate(fail: (e: unknown) => void): UnzipDecoderConstructor {
  let shared = new Uint8Array(SHARED_BUFFER_BYTES);
  return class SharedBufferInflate {
    static compression = 8;
    ondata!: (err: Error | null, data: Uint8Array, final: boolean) => void;
    private parts: Uint8Array[] = [];
    private readonly name: string;
    private readonly originalSize: number | undefined;

    constructor(name: string, _size?: number, originalSize?: number) {
      this.name = name;
      this.originalSize = originalSize;
    }

    push(chunk: Uint8Array, final: boolean): void {
      try {
        if (!final) {
          if (chunk.length > 0) this.parts.push(chunk);
          return;
        }
        // The archive is given to the reader in one piece, so a file's
        // compressed bytes arrive in one piece too. Anything else is put
        // back together first.
        let compressed = chunk;
        if (this.parts.length > 0) {
          if (chunk.length > 0) this.parts.push(chunk);
          compressed = Buffer.concat(this.parts);
          this.parts = [];
        }
        const size = this.originalSize;
        if (size === undefined) {
          // An archive that does not say how large the file is. Ours always
          // does; this keeps any other readable, at the old cost.
          this.ondata(null, inflateSync(compressed), true);
          return;
        }
        // One byte more than the file needs, so that a file longer than the
        // archive claims shows up as too long rather than being cut to fit.
        if (shared.length <= size) shared = new Uint8Array(Math.max(size + 1, shared.length * 2));
        const out = inflateSync(compressed, { out: shared });
        if (out.length !== size) {
          throw new Error(`archive entry "${this.name}" is not the size the archive gives for it`);
        }
        this.ondata(null, out, true);
      } catch (e) {
        fail(e);
      }
    }
  };
}

export function ensureExtracted(
  payload: Uint8Array,
  appDir: string,
  options: ExtractOptions = {}
): ExtractResult {
  if (isExtracted(appDir)) {
    return { appDir, extracted: false, fileCount: 0, elapsedMs: 0 };
  }

  const startedAt = Date.now();
  // Our own process id: anything under this name is from a process that is
  // gone (ids are reused), never from one still writing.
  const tmpDir = `${appDir}.tmp-${process.pid}`;
  fs.rmSync(tmpDir, { recursive: true, force: true });

  let fileCount = 0;
  let placed = false;
  try {
    const root = path.resolve(tmpDir);
    let failure: unknown = null;
    const fail = (e: unknown) => {
      failure ??= e;
    };
    const unzipper = new Unzip((entry) => {
      if (failure) return;
      const name = entry.name;
      if (name.endsWith("/")) return;
      try {
        // Zip-slip guard. Entry names are data as far as this code is
        // concerned, so refuse anything that would land outside the
        // extraction directory: absolute paths, drive letters, NUL bytes, or
        // `..` segments that climb back out after resolution.
        if (name.includes("\0") || path.isAbsolute(name)) {
          throw new Error(`refusing to extract unsafe archive entry "${name}"`);
        }
        const destination = path.resolve(root, name);
        if (destination === root || !destination.startsWith(root + path.sep)) {
          throw new Error(
            `refusing to extract archive entry "${name}" outside the target directory`
          );
        }
        // An entry normally arrives whole, as one piece that may be the
        // shared buffer (see SharedBufferInflate): it is written out here,
        // before the next entry is read into the same place.
        const pieces: Uint8Array[] = [];
        entry.ondata = (err, piece, final) => {
          if (failure) return;
          try {
            if (err) throw err;
            if (!final) {
              // Kept past this call, so it needs bytes of its own.
              if (piece.length > 0) pieces.push(piece.slice());
              return;
            }
            if (pieces.length > 0 && piece.length > 0) pieces.push(piece);
            const bytes = pieces.length > 0 ? Buffer.concat(pieces) : piece;
            retrySync(() => fs.mkdirSync(path.dirname(destination), { recursive: true }), {
              totalMs: 2000,
            });
            retrySync(() => fs.writeFileSync(destination, bytes), { totalMs: 2000 });
            fileCount++;
          } catch (e) {
            fail(e);
          }
        };
        entry.start();
      } catch (e) {
        fail(e);
      }
    });
    unzipper.register(UnzipPassThrough);
    unzipper.register(sharedBufferInflate(fail));
    try {
      unzipper.push(payload, true);
    } catch (e) {
      fail(e);
    }
    if (failure) throw failure;
    // Reading entry by entry does not notice an archive that simply ends
    // early, or is not an archive: it finds nothing more and stops.
    if (fileCount === 0) throw new Error("the application archive holds no files");
    // The marker alone is flushed to disk before the rename. Flushing every
    // file as well costs about a second on Linux (2,300 files) and more on
    // Windows; a copy damaged by a power cut right after unpacking is instead
    // caught by the check made before every start, and unpacked again.
    const markerFd = fs.openSync(path.join(tmpDir, MARKER), "w");
    try {
      fs.writeSync(markerFd, `${new Date().toISOString()}\n`);
      fs.fsyncSync(markerFd);
    } finally {
      fs.closeSync(markerFd);
    }
    retrySync(() => fs.mkdirSync(path.dirname(appDir), { recursive: true }), { totalMs: 2000 });
    placed = moveIntoPlace(tmpDir, appDir, options.renameRetryMs ?? FINAL_RENAME_RETRY_MS);
  } catch (e) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    throw e;
  }

  return {
    appDir,
    extracted: placed,
    fileCount: placed ? fileCount : 0,
    elapsedMs: Date.now() - startedAt,
  };
}

export interface PruneDeps {
  isAlive?: (pid: number) => boolean;
  /** Versions to leave alone, by folder name (see oldCopiesInUse, rescue.ts). */
  spare?: readonly string[];
}

/**
 * The folders this user's processes work in, or null when that can't be told.
 */
async function workingFolders(platform: NodeJS.Platform): Promise<string[] | null> {
  if (platform === "linux") {
    try {
      return fs.readdirSync("/proc").flatMap((name) => {
        if (!/^\d+$/.test(name)) return [];
        try {
          return [fs.readlinkSync(`/proc/${name}/cwd`)];
        } catch {
          return []; // Gone since, or somebody else's.
        }
      });
    } catch {
      return null;
    }
  }
  return new Promise((resolve) => {
    const args = ["-a", "-d", "cwd", "-u", String(process.getuid?.() ?? 0), "-Fn"];
    execFile("/usr/sbin/lsof", args, { timeout: 10_000, maxBuffer: 16 << 20 }, (_e, stdout) => {
      // It ends with an error when there is one process it may not look into.
      const folders = stdout.split("\n").flatMap((line) => (line.startsWith("n") ? [line.slice(1)] : []));
      resolve(folders.length > 0 ? folders : null);
    });
  });
}

/**
 * The versions some process runs from, by where it works: a server makes its
 * own copy the working directory. This is how one is found that leaves no note
 * (see markInUse), which versions up to 1.0.0 do not. When it can't be told,
 * all of them. Windows needs no such care: it does not let the working
 * directory of a process be moved or deleted.
 */
export async function oldCopiesInUse(
  appRoot: string,
  platform: NodeJS.Platform = process.platform,
  folders: (platform: NodeJS.Platform) => Promise<string[] | null> = workingFolders
): Promise<string[]> {
  if (platform === "win32") return [];
  let names: string[];
  let root: string;
  try {
    root = fs.realpathSync(appRoot);
    names = fs.readdirSync(root).filter((name) => VERSION_DIR_RE.test(name));
  } catch {
    return [];
  }
  const worked = await folders(platform);
  if (!worked) return names;
  const inside = (dir: string) => worked.some((w) => w === dir || w.startsWith(dir + path.sep));
  return names.filter((name) => inside(path.join(root, name)));
}

/**
 * Say that this process runs from `appDir`. The server loads parts of itself
 * on first use, so a newer version that started beside it, and cleaned up,
 * took the rest of the program away under it. Returns what takes the note
 * back; it is only a file beside the folder, so older launchers ignore it.
 */
export function markInUse(appDir: string): () => void {
  const note = `${appDir}.run-${process.pid}`;
  try {
    fs.writeFileSync(note, `${new Date().toISOString()}\n`);
  } catch {
    // A folder that can't be written to can't be cleaned up either.
  }
  return () => {
    try {
      fs.rmSync(note, { force: true });
    } catch {
      // Best effort on the way out: the next clean-up takes it.
    }
  };
}

/** The versions other processes run from. Notes whose process is gone are removed. */
function versionsInUse(appRoot: string, isAlive: (pid: number) => boolean): Set<string> {
  const inUse = new Set<string>();
  for (const name of fs.readdirSync(appRoot)) {
    const note = RUN_FILE_RE.exec(name);
    if (!note || Number(note[2]) === process.pid) continue;
    if (isAlive(Number(note[2]))) inUse.add(note[1]);
    else fs.rmSync(path.join(appRoot, name), { force: true });
  }
  return inUse;
}

/**
 * The folders in `appRoot` that this launcher may delete, other than
 * `keepDir`: complete copies of other versions that nothing runs from,
 * temporary folders whose process is gone, and folders already being
 * discarded.
 */
function deletable(appRoot: string, keepDir: string | null, deps: PruneDeps): string[] {
  const isAlive = deps.isAlive ?? isProcessAlive;
  let entries: fs.Dirent[];
  let inUse: Set<string>;
  try {
    inUse = versionsInUse(appRoot, isAlive);
    for (const name of deps.spare ?? []) inUse.add(name);
    entries = fs.readdirSync(appRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const entry of entries) {
    // Never a file, and never a link: only a real folder with one of our names.
    if (!entry.isDirectory()) continue;
    const full = path.join(appRoot, entry.name);
    if (keepDir !== null && full === keepDir) continue;
    const own = classifyName(entry.name);
    if (!own) continue;
    if (own.kind === "version" && (!isExtracted(full) || inUse.has(entry.name))) continue;
    if (own.kind === "tmp" && (own.pid === process.pid || isAlive(own.pid))) continue;
    out.push(entry.name);
  }
  return out.sort();
}

function remove(appRoot: string, name: string, renameRetryMs?: number): boolean {
  const full = path.join(appRoot, name);
  const own = classifyName(name);
  if (own?.kind === "version") return discardDir(full, renameRetryMs);
  try {
    fs.rmSync(full, { recursive: true, force: true, maxRetries: 3 });
    return true;
  } catch {
    return false; // Locked by a scanner or another instance - try again next launch.
  }
}

/** Delete our own folders other than `keepDir` (see deletable). Best effort. */
export function pruneOtherVersions(appRoot: string, keepDir: string, deps: PruneDeps = {}): string[] {
  return deletable(appRoot, keepDir, deps).filter((name) => remove(appRoot, name));
}

/**
 * --reset-app-cache: delete every unpacked copy this launcher made, the
 * current version's included, and nothing else in the folder.
 */
export function resetAppCache(appRoot: string, deps: PruneDeps = {}): string[] {
  return deletable(appRoot, null, deps).filter((name) => remove(appRoot, name, DISCARD_RETRY_MS));
}
