import fs from "node:fs";
import path from "node:path";
import { classifyName, MARKER } from "./extract.ts";
import { writeFileAtomicSync } from "./fsutil.ts";
import { isInside, type AnchoredPath } from "./paths.ts";

/**
 * Bringing along what an earlier version kept in its own folder.
 *
 * A relative path in the settings used to mean a place inside the unpacked
 * copy (see anchorPathSettings), and that copy goes once this version has
 * started. The audit log, the sign-on settings and the keys in it are copied
 * to where the same setting points now, each of them once.
 *
 * Nothing is lost on the way: what can't be brought stays where it is, along
 * with the copy it is in, and is named.
 */

/** Names of what has been brought, in the data folder. */
const RECORD = "brought.json";

/** The log's own file and its older parts: as many as the log page reads. */
const LOG_PARTS = ["", ...Array.from({ length: 9 }, (_, i) => `.${i + 1}`)];

export interface RescueReport {
  /** What was done, for the window. */
  notes: string[];
  /** What was not brought, and why. */
  problems: string[];
  /** The copies those are in: they have to stay. */
  keep: string[];
}

interface Copy {
  name: string;
  dir: string;
  /** When it was unpacked, as its marker says. The same version may be again. */
  unpacked: string;
}

/** The unpacked copies in `appRoot`, the most recent first. */
function copies(appRoot: string): Copy[] {
  let names: string[];
  try {
    names = fs.readdirSync(appRoot);
  } catch {
    return [];
  }
  return names
    .filter((name) => classifyName(name)?.kind === "version")
    .map((name) => {
      const dir = path.join(appRoot, name);
      let unpacked = "";
      let at = 0;
      try {
        unpacked = fs.readFileSync(path.join(dir, MARKER), "utf-8").trim();
        at = fs.statSync(path.join(dir, MARKER)).mtimeMs;
      } catch {
        // Half unpacked, or half deleted. It may hold something all the same.
      }
      return { name, dir, unpacked, at };
    })
    .sort((a, b) => b.at - a.at);
}

function readRecord(file: string): string[] {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf-8"));
    return Array.isArray(parsed) ? parsed.filter((x) => typeof x === "string") : [];
  } catch {
    return [];
  }
}

const mtime = (file: string): number => fs.statSync(file).mtimeMs;

const sameContent = (a: string, b: string): boolean =>
  fs.statSync(a).size === fs.statSync(b).size && fs.readFileSync(a).equals(fs.readFileSync(b));

/** Copy a file, never over another, with its date: that is what tells which of two is the newer. */
function copyWithDate(from: string, to: string): void {
  fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
  const { atime, mtime: written } = fs.statSync(from);
  fs.utimesSync(to, atime, written);
}

/** Rename each `[from, to]` in turn, never over another file. All or none. */
function renameAll(moves: Array<[from: string, to: string]>): void {
  const done: Array<[string, string]> = [];
  try {
    for (const [from, to] of moves) {
      if (fs.existsSync(to)) throw new Error(`${to} is in the way`);
      fs.renameSync(from, to);
      done.push([from, to]);
    }
  } catch (e) {
    for (const [from, to] of done.reverse()) fs.renameSync(to, from);
    throw e;
  }
}

/**
 * Put the log at `from`, with its older parts, among the files at `to`. Both
 * have entries nobody else has, so all of them stay: the more recent log
 * first, which is the order they are read in.
 */
function bringLog(from: string, to: string): string | null {
  const theirs = LOG_PARTS.map((part) => from + part).filter((file) => fs.existsSync(file));
  const ours = LOG_PARTS.flatMap((part, at) => (fs.existsSync(to + part) ? [{ file: to + part, at }] : []));
  if (ours.length > 0 && sameContent(from, ours[0].file)) return null;
  const last = ours.at(-1)?.at ?? -1;
  if (last + theirs.length >= LOG_PARTS.length) {
    throw new Error(`there are too many parts of ${to} already`);
  }
  // Copied under other names first, so that what can go wrong does so before
  // anything is moved.
  const staged = theirs.map((_, i) => `${to}.bringing-${process.pid}-${i}`);
  try {
    theirs.forEach((file, i) => copyWithDate(file, staged[i]));
    const theirsFirst = ours.length === 0 || mtime(from) >= mtime(ours[0].file);
    const places = staged.map((file, i): [string, string] => [
      file,
      to + LOG_PARTS[theirsFirst ? i : last + 1 + i],
    ]);
    const makeRoom = theirsFirst
      ? ours.map(({ file, at }): [string, string] => [file, to + LOG_PARTS[at + staged.length]]).reverse()
      : [];
    renameAll([...makeRoom, ...places]);
  } finally {
    for (const file of staged) fs.rmSync(file, { force: true });
  }
  return ours.length === 0
    ? `brought what the previous version kept in its own folder to ${to}.`
    : `added what the previous version kept in its own folder to the log at ${to}.`;
}

/**
 * Bring a single file: sign-on settings, or a key. When there is one already
 * the newer of the two is used, and the other is kept beside it.
 */
function bringFile(from: string, to: string, copy: string): string | null {
  if (!fs.existsSync(to)) {
    copyWithDate(from, to);
    return `brought what the previous version kept in its own folder to ${to}.`;
  }
  if (sameContent(from, to)) return null;
  const aside = `${to}.from-${copy}`;
  if (fs.existsSync(aside)) throw new Error(`${aside} is in the way`);
  if (mtime(from) <= mtime(to)) {
    copyWithDate(from, aside);
    return `${to} is used. The previous version had an older one, which is now ${aside}.`;
  }
  const replaced = `${to}.before-${copy}`;
  const staged = `${to}.bringing-${process.pid}`;
  try {
    copyWithDate(from, staged);
    renameAll([
      [to, replaced],
      [staged, to],
    ]);
  } finally {
    fs.rmSync(staged, { force: true });
  }
  return `brought the one the previous version used to ${to}. The older one that was there is now ${replaced}.`;
}

/** Bring every file of a folder of keys that is not there yet. */
function bringFolder(from: string, to: string): string | null {
  const names = fs
    .readdirSync(from, { recursive: true, encoding: "utf-8" })
    .filter((name) => fs.statSync(path.join(from, name)).isFile());
  const clashes: string[] = [];
  let brought = 0;
  for (const name of names) {
    const target = path.join(to, name);
    if (!fs.existsSync(target)) {
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      copyWithDate(path.join(from, name), target);
      brought++;
    } else if (!sameContent(path.join(from, name), target)) {
      clashes.push(name);
    }
  }
  if (clashes.length > 0) {
    throw new Error(`${to} has another file by the name of ${clashes.join(", ")}`);
  }
  return brought > 0 ? `brought what the previous version kept in its own folder to ${to}.` : null;
}

function bring(setting: AnchoredPath, from: string, copy: Copy): string | null {
  const isFolder = fs.statSync(from).isDirectory();
  if (isFolder !== (setting.name === "GWS_CREDENTIALS_DIR")) return null;
  if (isFolder) return bringFolder(from, setting.target);
  fs.mkdirSync(path.dirname(setting.target), { recursive: true, mode: 0o700 });
  return setting.name === "AUDIT_LOG_PATH"
    ? bringLog(from, setting.target)
    : bringFile(from, setting.target, copy.name);
}

/** See the top of this file. `anchored` are the settings whose path was relative. */
export function rescueFromOldCopies(
  appRoot: string,
  anchored: readonly AnchoredPath[],
  dataDir: string
): RescueReport {
  const report: RescueReport = { notes: [], problems: [], keep: [] };
  const newestFirst = anchored.length > 0 ? copies(appRoot) : [];
  if (newestFirst.length === 0) return report;

  // An old copy can stay for a while (another copy of the program may be
  // running from it), and what was brought from it may have been changed or
  // deleted on purpose since.
  const recordFile = path.join(dataDir, RECORD);
  const done = new Set(readRecord(recordFile));
  const knownBefore = done.size;
  for (const setting of anchored) {
    // Logs are put in order of their age as they come, so the oldest first.
    const order = setting.name === "AUDIT_LOG_PATH" ? [...newestFirst].reverse() : newestFirst;
    for (const copy of order) {
      const from = path.resolve(copy.dir, setting.relative);
      // "../audit.log" was outside the copy, where nothing deletes it.
      if (!isInside(copy.dir, from) || from === setting.target || !fs.existsSync(from)) continue;
      const mark = `${copy.name} ${copy.unpacked} ${setting.name}`;
      if (done.has(mark)) continue;
      try {
        const note = bring(setting, from, copy);
        if (note) report.notes.push(`${setting.name}: ${note}`);
        done.add(mark);
      } catch (e) {
        report.problems.push(
          `${setting.name}: what the previous version kept in ${from} could not be brought to ` +
            `${setting.target} (${e instanceof Error ? e.message : String(e)}). It stays there. ` +
            `Move it by hand to go on using it.`
        );
        report.keep.push(copy.name);
      }
    }
  }
  if (done.size > knownBefore) {
    try {
      writeFileAtomicSync(recordFile, `${JSON.stringify([...done], null, 2)}\n`);
    } catch {
      // Then it is looked at once more, and found to be there already.
    }
  }
  return report;
}
