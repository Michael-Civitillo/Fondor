import fs from "node:fs";
import path from "node:path";
import { classifyName, MARKER } from "./extract.ts";
import type { AnchoredPath } from "./paths.ts";

/** The audit log is kept in a few files: audit.log, audit.log.1, ... */
const ROTATED = ["", ".1", ".2", ".3"];

/** The unpacked copies in `appRoot`, the most recent first. */
function copies(appRoot: string): string[] {
  let names: string[];
  try {
    names = fs.readdirSync(appRoot);
  } catch {
    return [];
  }
  const age = (dir: string): number => {
    try {
      return fs.statSync(path.join(dir, MARKER)).mtimeMs;
    } catch {
      return 0;
    }
  };
  return names
    .filter((name) => classifyName(name)?.kind === "version")
    .map((name) => path.join(appRoot, name))
    .sort((a, b) => age(b) - age(a));
}

/**
 * Bring along what an earlier version kept in its own folder.
 *
 * A relative path in the settings used to mean a place inside the unpacked
 * copy (see anchorPathSettings), and that copy goes once this version has
 * started: the audit log, the sign-on settings and the keys in it are copied
 * to where the same setting points now. What is already there is never
 * written over. Returns what was brought.
 */
export function rescueFromOldCopies(
  appRoot: string,
  anchored: readonly AnchoredPath[]
): AnchoredPath[] {
  const brought: AnchoredPath[] = [];
  for (const setting of anchored) {
    for (const copy of copies(appRoot)) {
      const from = path.resolve(copy, setting.relative);
      // "../audit.log" was outside the copy, where nothing deletes it.
      if (!from.startsWith(copy + path.sep) || !fs.existsSync(from)) continue;
      if (fs.statSync(from).isDirectory()) {
        fs.mkdirSync(setting.target, { recursive: true, mode: 0o700 });
        fs.cpSync(from, setting.target, { recursive: true, force: false });
      } else {
        if (fs.existsSync(setting.target)) break;
        fs.mkdirSync(path.dirname(setting.target), { recursive: true, mode: 0o700 });
        for (const suffix of ROTATED) {
          if (fs.existsSync(from + suffix)) {
            fs.copyFileSync(from + suffix, setting.target + suffix, fs.constants.COPYFILE_EXCL);
          }
        }
      }
      brought.push(setting);
      break;
    }
  }
  return brought;
}
