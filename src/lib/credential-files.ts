import {
  existsSync,
  openSync,
  readSync,
  closeSync,
  fstatSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
} from "fs";
import { createHash, createPrivateKey } from "crypto";
import path from "path";
import type { Tenant } from "./tenant-types";
import { withFileLock, writeTextFileAtomic } from "./json-store";
import { validateCredentialsFilePath, ValidationError } from "./validate";
import { dataPath } from "./data-dir";
import {
  DAMAGED_KEY,
  inspectServiceAccountKey,
  MAX_KEY_FILE_BYTES,
  type KeyFacts,
  type KeyInspection,
} from "./service-account-key";

/**
 * Bundling of service-account key FILES into configuration exports, and
 * putting them back on disk during import — so backup/restore is a single
 * file with no side-channel key copying.
 */

/** Service-account keys are ~2.5 KB; anything near this cap isn't one. */
export const MAX_CREDENTIAL_FILE_BYTES = MAX_KEY_FILE_BYTES;

/**
 * Read every tenant's key file for embedding in an export bundle, deduped by
 * path (tenants may share a key). A file that is missing, unreadable,
 * oversized or not a key can't be embedded: the bundle then carries only the
 * path, and `missing` names the tenants that concerns. Whoever made a backup
 * has to hear that now, while the key can still be found, and not when they
 * restore it.
 */
export function collectCredentialFiles(tenants: Tenant[]): {
  files: Record<string, string>;
  missing: string[];
} {
  const files: Record<string, string> = {};
  const missing: string[] = [];
  for (const { name, credentialsFile: p } of tenants) {
    if (p && files[p] !== undefined) continue;
    let raw = "";
    try {
      raw = readFileSync(p, "utf-8");
    } catch {
      // Named below.
    }
    // Only a service-account key is worth embedding. Anything else that
    // happens to be JSON at that path (a tenant pointed at the wrong file,
    // or at a file it should not be reading) stays out of the bundle.
    if (Buffer.byteLength(raw, "utf-8") <= MAX_CREDENTIAL_FILE_BYTES && looksLikeServiceAccountKey(raw)) {
      files[p] = raw;
    } else {
      missing.push(name);
    }
  }
  return { files, missing };
}

function looksLikeServiceAccountKey(raw: string): boolean {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    return (
      !!parsed &&
      typeof parsed === "object" &&
      typeof parsed.client_email === "string" &&
      typeof parsed.private_key === "string"
    );
  } catch {
    return false;
  }
}

/**
 * The one directory a restore is allowed to write into: the operator's
 * allowlisted directory when one is configured, otherwise a `credentials/`
 * directory in the data directory (gitignored).
 */
export function credentialFallbackDir(): string {
  const allowed = process.env.GWS_CREDENTIALS_DIR;
  return allowed
    ? path.resolve(allowed)
    : dataPath("credentials");
}

/** True when `candidate` resolves to a path strictly inside `dir`. */
function isInside(dir: string, candidate: string): boolean {
  const rel = path.relative(path.resolve(dir), path.resolve(candidate));
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * A filesystem-safe basename derived from the bundle's original path, which
 * may come from a different OS entirely (e.g. `C:\keys\sa.json` restored
 * onto Linux).
 */
function safeBaseName(originalPath: string): string {
  const last = originalPath.split(/[\\/]/).filter(Boolean).pop() ?? "";
  let name = last.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[-.]+/, "");
  if (!name || /^\.?json$/i.test(name)) name = "service-account.json";
  if (!name.toLowerCase().endsWith(".json")) name += ".json";
  return name;
}

/**
 * Ensure `content` exists at `target`. An existing identical file is left
 * alone. An existing different one is "taken", unless `replace` says the name
 * is for this content only (see contentMark): what is there then has been
 * changed or damaged since, and is moved aside to `<target>.bak-<ts>`.
 */
async function writeKeyFile(
  target: string,
  content: string,
  opts: { replace: boolean }
): Promise<"written" | "unchanged" | "taken"> {
  let existing: string | null = null;
  try {
    existing = readFileSync(target, "utf-8");
  } catch (e) {
    // There, but not readable here: somebody's, and not to be written over.
    if ((e as NodeJS.ErrnoException)?.code !== "ENOENT" && !opts.replace) return "taken";
  }
  if (existing === content) return "unchanged";
  if (existing !== null) {
    if (!opts.replace) return "taken";
    try {
      renameSync(target, `${target}.bak-${Date.now()}`);
    } catch {
      // Couldn't move it aside; the atomic write below still replaces it.
    }
  }
  await writeTextFileAtomic(target, content);
  return "written";
}

export interface CredentialPlacement {
  /** Validated path the importing tenant(s) should point at. */
  path: string;
  restored: boolean;
  /** This restore made the file, so it goes again if the restore fails. */
  created: boolean;
  note?: string;
  warning?: string;
}

/**
 * Put one embedded key file from a bundle onto this machine.
 *
 * A bundle's path is data, not an instruction: the only place a restore ever
 * writes is the credentials directory (see credentialFallbackDir). The
 * original path is honoured when it already points inside that directory,
 * so restoring onto the same layout is exact; anything else — a different
 * OS, a path elsewhere on the disk, a path that merely ends in `.json` — is
 * relocated into the directory and the tenant re-pointed automatically.
 *
 * A file that is there and holds another key is never touched. It belongs to
 * a tenant this server has now, which has to keep working if the restore
 * fails, or to one this very bundle put there a moment ago. The key then
 * gets the name an upload of it would get, which ends in a hash of its
 * content: nobody else's, and the same one again for the same bundle.
 */
export async function placeCredentialFile(
  originalPath: string,
  validatedPath: string | null,
  content: string
): Promise<CredentialPlacement> {
  const dir = credentialFallbackDir();
  const own = validatedPath && isInside(dir, validatedPath) ? validatedPath : null;
  const plain = path.join(dir, safeBaseName(originalPath));
  const marked = plain.replace(/\.json$/i, `-${contentMark(content)}.json`);

  let problem = "";
  for (const candidate of [own ?? plain, marked]) {
    try {
      const target = validateCredentialsFilePath(candidate);
      const action = await writeKeyFile(target, content, { replace: candidate === marked });
      if (action === "taken") continue;
      return {
        path: target,
        restored: true,
        created: action === "written",
        note:
          target === originalPath
            ? undefined
            : own
              ? `${own} is another key on this server and was left as it is. The bundle's key is in ${target}.`
              : `Key file from ${originalPath} restored to ${target} (restores only write inside the credentials directory).`,
      };
    } catch (e) {
      // Not writable (missing mount, permissions, a full disk).
      problem = e instanceof Error ? e.message : String(e);
    }
  }
  return {
    path: marked,
    restored: false,
    created: false,
    warning: `Could not write the key file for ${originalPath} to ${marked} — copy it there manually (${problem}).`,
  };
}

/** Take back a key file this restore made, when the restore did not go through. */
export function discardPlacedKey(placement: CredentialPlacement, tenants: readonly Tenant[]): void {
  if (!placement.created) return;
  if (tenants.some((t) => mayBeSameFile(t.credentialsFile, placement.path))) return;
  try {
    unlinkSync(placement.path);
  } catch {
    // Left behind: a key no tenant uses.
  }
}

// ---------------------------------------------------------------------------
// Keys a person hands over in the browser, and keys already on this server
// ---------------------------------------------------------------------------

/**
 * Is this a service account key this server can sign with? The shared check
 * names a wrong or incomplete file; loading the key is the last word on
 * whether what is inside it is still a key.
 */
function inspectKeyText(raw: string): KeyInspection {
  const inspected = inspectServiceAccountKey(raw);
  if (!inspected.ok) return inspected;
  try {
    const key = createPrivateKey((JSON.parse(raw) as { private_key: string }).private_key);
    // What Google issues, and the only kind its token requests are signed with.
    if (key.asymmetricKeyType === "rsa") return inspected;
  } catch {
    // Said below, in our own words: the library's would name file offsets.
  }
  return { ok: false, problem: DAMAGED_KEY };
}

/**
 * Look at the file a tenant is about to be pointed at, and say what is wrong
 * with it in words the person at the form can act on. `filePath` must already
 * have been through validateCredentialsFilePath.
 *
 * At most the first 64 KB is read, so naming a huge file costs nothing, and
 * the answer never quotes what the file holds.
 */
export function inspectKeyFileAt(filePath: string): KeyInspection {
  let fd: number;
  try {
    fd = openSync(filePath, "r");
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code;
    return {
      ok: false,
      problem:
        code === "ENOENT" || code === "ENOTDIR"
          ? "There is no file at that path on the server. Check the path, or upload the key file instead."
          : code === "EACCES" || code === "EPERM"
            ? "The server is not allowed to read the file at that path. Check its permissions, or upload the key file instead."
            : "The server could not open the file at that path.",
    };
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      return { ok: false, problem: "That path is a folder, not a key file." };
    }
    if (stat.size > MAX_KEY_FILE_BYTES) {
      return {
        ok: false,
        problem: "That file is too large to be a service account key, which is about 2 KB.",
      };
    }
    const buffer = Buffer.alloc(MAX_KEY_FILE_BYTES);
    let length = 0;
    for (;;) {
      const n = readSync(fd, buffer, length, buffer.length - length, null);
      if (n <= 0) break;
      length += n;
      if (length >= buffer.length) break;
    }
    return inspectKeyText(buffer.toString("utf-8", 0, length));
  } catch {
    return { ok: false, problem: "The server could not read the file at that path." };
  } finally {
    closeSync(fd);
  }
}

/** A short, filesystem-safe name taken from the service account's address. */
function keyFileStem(facts: KeyFacts): string {
  const stem = facts.clientEmail
    .split("@")[0]
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, 40);
  return stem || "service-account";
}

/**
 * The end of an uploaded key's file name. Sixteen hex characters: two
 * different keys must never share a name, since writing the second would move
 * the first aside from under its tenant.
 */
function contentMark(content: string): string {
  return createHash("sha256").update(content).digest("hex").slice(0, 16);
}

/**
 * Whether this path is a copy the server made of a key somebody uploaded, by
 * where it is and what it is called. Any other key file belongs to whoever
 * put it there, and is never touched.
 */
export function isUploadedKeyPath(filePath: string): boolean {
  const full = path.resolve(filePath);
  return (
    UPLOADED_KEY_NAME.test(path.basename(full)) &&
    realFolder(path.dirname(full)) === realFolder(credentialFallbackDir())
  );
}

const UPLOADED_KEY_NAME = /^[A-Za-z0-9._-]+-[0-9a-f]{16}\.json$/;

/**
 * Where a tenant's key file is now. The path is stored in full, so moving the
 * data folder left every tenant with a key kept there pointing at where the
 * key used to be: another drive letter for a USB stick is enough, and the key
 * sat unread in the folder that had moved. An uploaded key's name says what is
 * in the file, so a file of that name in today's folder is the same key. One
 * that came back with a restored configuration has the name it always had, and
 * is known by the folder as well: it was in one called what today's is.
 */
export function currentKeyPath(stored: string): string {
  // Split by hand: the path may be another system's.
  const [name = "", parent = ""] = stored.split(/[\\/]/).reverse();
  if (!name || existsSync(stored)) return stored;
  const folder = credentialFallbackDir();
  const wasInIt = parent.toLowerCase() === path.basename(folder).toLowerCase();
  if (!UPLOADED_KEY_NAME.test(name) && !wasInIt) return stored;
  const here = path.join(folder, name);
  return existsSync(here) ? here : stored;
}

/** Where a folder really is, whatever link or letter case it was reached by. */
function realFolder(dir: string): string {
  try {
    return realpathSync.native(dir);
  } catch {
    return path.resolve(dir);
  }
}

/**
 * Whether two paths lead to one file. By the file and not by the text: a
 * tenant can point at a key through a link, or in other letter case where the
 * system doesn't tell the two apart. When it can't be told, the answer is
 * yes, because it is asked before deleting.
 */
function mayBeSameFile(a: string, b: string): boolean {
  if (path.resolve(a) === path.resolve(b)) return true;
  try {
    const one = statSync(a, { bigint: true });
    const two = statSync(b, { bigint: true });
    return one.dev === two.dev && one.ino === two.ino;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code;
    return code !== "ENOENT" && code !== "ENOTDIR";
  }
}

/**
 * Storing a key and saving the tenant that points at it are two steps, and so
 * are seeing that nothing uses a key and deleting it. This keeps one pair
 * from landing in the middle of the other, where it would delete a key that
 * is about to be used.
 */
export function withKeysLocked<T>(work: () => Promise<T>): Promise<T> {
  return withFileLock(`${path.resolve(credentialFallbackDir())}/*`, work);
}

/**
 * Uploaded keys in the credentials folder that no tenant uses, out of those
 * some tenants used before. For a restore, which replaces the whole tenant
 * list: it deletes no key itself, since the bundle may turn out to be the
 * wrong one, and says which are still there instead.
 */
export function unusedUploadedKeys(
  before: readonly Tenant[],
  after: readonly Tenant[]
): string[] {
  const left = new Set<string>();
  for (const { credentialsFile } of before) {
    if (!isUploadedKeyPath(credentialsFile)) continue;
    if (after.some((t) => mayBeSameFile(t.credentialsFile, credentialsFile))) continue;
    try {
      if (statSync(credentialsFile).isFile()) left.add(path.resolve(credentialsFile));
    } catch {
      // Gone already.
    }
  }
  return [...left];
}

/**
 * Delete an uploaded key that nothing uses any more: its tenant was given
 * another one, or is gone. A private key left lying in the data folder, and
 * in every backup of it, still opens the Workspace it was made for.
 *
 * Only ever the server's own copy: a file in the credentials folder whose
 * name carries the mark of what is in it. Returns whether it was deleted.
 * Never throws: failing to tidy up must not fail the change that was made.
 */
export function removeUnusedUploadedKey(filePath: string, tenants: readonly Tenant[]): boolean {
  if (!isUploadedKeyPath(filePath)) return false;
  const full = path.resolve(filePath);
  const inUse = [
    ...tenants.map((t) => t.credentialsFile),
    process.env.GOOGLE_WORKSPACE_CLI_CREDENTIALS_FILE?.trim() ?? "",
  ];
  if (inUse.some((used) => used !== "" && mayBeSameFile(used, full))) return false;
  try {
    if (!full.endsWith(`-${contentMark(readFileSync(full, "utf-8"))}.json`)) return false;
    unlinkSync(full);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code !== "ENOENT") {
      console.warn(
        `[credentials] could not delete the unused key file ${full}: ${
          e instanceof Error ? e.message : String(e)
        }`
      );
    }
    return false;
  }
}

/**
 * Keep a key the browser sent: check it is one, write it into the
 * credentials folder (0600, the same folder a configuration restore uses),
 * and return the path a tenant should point at with what the key says about
 * itself.
 *
 * The name ends in a hash of the content, so sending the same key twice
 * lands on the same file, and a new key for the same service account gets a
 * file of its own without disturbing the tenant still using the old one.
 */
export async function storeUploadedKey(
  content: string
): Promise<{ path: string; facts: KeyFacts }> {
  if (Buffer.byteLength(content, "utf-8") > MAX_KEY_FILE_BYTES) {
    throw new ValidationError(
      "That file is too large to be a service account key, which is about 2 KB."
    );
  }
  const inspected = inspectKeyText(content);
  if (!inspected.ok) throw new ValidationError(inspected.problem);

  const name = `${keyFileStem(inspected.facts)}-${contentMark(content)}.json`;
  const target = validateCredentialsFilePath(path.join(credentialFallbackDir(), name));
  try {
    await writeKeyFile(target, content, { replace: true });
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code;
    throw new Error(
      `The server could not save the key file in ${credentialFallbackDir()}` +
        (code ? ` (${code})` : "") +
        ". Check that folder can be written to, or put the file on the server yourself and give its path."
    );
  }
  return { path: target, facts: inspected.facts };
}
