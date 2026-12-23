import path from "node:path";
import fs from "node:fs";
import os from "node:os";

/**
 * Where the packaged build keeps things.
 *
 *   <root>/app/<version>-<hash>/   extracted application, disposable
 *   <root>/data/                   everything the operator would miss
 *
 * Two roots are possible. Normally <root> is the per-user application-data
 * folder, so the exe can live in Downloads and be replaced freely. In
 * "portable" mode — a `portable.txt` file beside the executable, or a `data`
 * folder there that an earlier portable run filled — <root> is the
 * executable's own folder, which is what makes a USB stick or a shared network
 * folder work.
 */

export const APP_FOLDER_NAME = "GoogleWorkspaceOpenAdmin";

export interface PathInputs {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  homedir: string;
  /** Directory holding the running executable. */
  exeDir: string;
  /** --root, if given. */
  rootFlag?: string | null;
  /** --data-dir, if given. */
  dataDirFlag?: string | null;
  /** Injectable for tests. */
  exists?: (p: string) => boolean;
}

export interface ResolvedPaths {
  root: string;
  appRoot: string;
  dataDir: string;
  portable: boolean;
  /** The file beside the executable that switched portable mode on. */
  portableTrigger: string | null;
  /**
   * True when the application folder is the per-user one, which only this
   * user can write to. False in portable mode and with --root.
   */
  defaultRoot: boolean;
  /** The data folder is the one OPEN_ADMIN_DATA_DIR names. */
  dataDirFromEnv: boolean;
}

/** Per-user application-data folder for this OS. */
export function defaultRoot(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  homedir: string
): string {
  if (platform === "win32") {
    const local = env.LOCALAPPDATA || path.join(homedir, "AppData", "Local");
    return path.join(local, APP_FOLDER_NAME);
  }
  if (platform === "darwin") {
    return path.join(homedir, "Library", "Application Support", APP_FOLDER_NAME);
  }
  const xdg = env.XDG_DATA_HOME || path.join(homedir, ".local", "share");
  return path.join(xdg, APP_FOLDER_NAME);
}

/**
 * True when the executable's own folder should hold app + data.
 *
 * `portable.txt` is the switch. A `data` folder counts only when it holds a
 * `launcher.json`, which every run writes on its first start: that is what
 * lets someone copy the executable and its `data` folder to another machine
 * and carry on. A bare `data` folder proves nothing — most people run this
 * from Downloads or the Desktop, where a folder with that name is likely to be
 * somebody else's, and taking it for ours would put the password file, tenants
 * and service-account keys in it.
 */
export function isPortableLayout(
  exeDir: string,
  exists: (p: string) => boolean
): boolean {
  return portableTrigger(exeDir, exists) !== null;
}

/** The file that makes this a portable layout, or null when it isn't one. */
export function portableTrigger(
  exeDir: string,
  exists: (p: string) => boolean
): string | null {
  for (const candidate of [
    path.join(exeDir, "portable.txt"),
    path.join(exeDir, "data", "launcher.json"),
  ]) {
    if (exists(candidate)) return candidate;
  }
  return null;
}

export function resolvePaths(input: PathInputs): ResolvedPaths {
  const exists = input.exists ?? ((p: string) => fs.existsSync(p));
  const trigger = input.rootFlag ? null : portableTrigger(input.exeDir, exists);
  const portable = trigger !== null;

  const root = input.rootFlag
    ? path.resolve(input.rootFlag)
    : portable
    ? input.exeDir
    : defaultRoot(input.platform, input.env, input.homedir);

  // OPEN_ADMIN_DATA_DIR counts with --root too: a service can keep the program
  // in one place and its data in another.
  const fromEnv = input.env.OPEN_ADMIN_DATA_DIR?.trim()
    ? path.resolve(input.env.OPEN_ADMIN_DATA_DIR.trim())
    : null;
  const dataDir = input.dataDirFlag
    ? path.resolve(input.dataDirFlag)
    : fromEnv ?? path.join(root, "data");

  return {
    root,
    appRoot: path.join(root, "app"),
    dataDir,
    portable,
    portableTrigger: trigger,
    defaultRoot: !input.rootFlag && !portable,
    dataDirFromEnv: fromEnv !== null && !input.dataDirFlag,
  };
}

/** Settings of the application that name a file or a folder. */
export const PATH_SETTINGS = [
  "AUDIT_LOG_PATH",
  "SSO_CONFIG_PATH",
  "GWS_CREDENTIALS_DIR",
  "GOOGLE_WORKSPACE_CLI_CREDENTIALS_FILE",
] as const;

export interface AnchoredPath {
  name: string;
  /** As it was given. */
  relative: string;
  /** What it means now. */
  target: string;
}

/** True when `target` is somewhere below `dir`. */
export function isInside(dir: string, target: string): boolean {
  const relative = path.relative(dir, target);
  return relative !== "" && relative.split(path.sep)[0] !== ".." && !path.isAbsolute(relative);
}

/**
 * Make relative paths in the settings absolute, before the server starts.
 *
 * The server's first act is to make its own folder the working directory: an
 * unpacked copy that is deleted when a newer version has started. An audit
 * log at "./audit.log", or keys in "./credentials", went with it. Now such a
 * path is taken from the data folder, wherever it was set. Not from the folder
 * the program was started in: that is another one for every way of starting
 * it, and may not be one to write in.
 *
 * "../../settings/sso.json" led out of the copy, to a folder that is still
 * there after an update. It stays in use, whether or not that file is in it
 * already. A folder that is there in any case (the application's own, and
 * those around it) says nothing: there it takes the file.
 */
export function anchorPathSettings(
  env: NodeJS.ProcessEnv,
  dataDir: string,
  appRoot: string,
  exists: (p: string) => boolean = (p) => fs.existsSync(p)
): AnchoredPath[] {
  const anchored: AnchoredPath[] = [];
  for (const name of PATH_SETTINGS) {
    const relative = env[name]?.trim();
    if (!relative || path.isAbsolute(relative)) continue;
    const copy = path.join(appRoot, "copy");
    const before = path.resolve(copy, relative);
    const folder = path.dirname(before);
    const wasUsed = exists(before) || (!isInside(folder, copy) && exists(folder));
    const target =
      !isInside(copy, before) && wasUsed ? before : path.resolve(dataDir, relative);
    env[name] = target;
    anchored.push({ name, relative, target });
  }
  return anchored;
}

/** Directory name for one payload: version plus a short content hash. */
export function appDirFor(appRoot: string, version: string, hash: string): string {
  return path.join(appRoot, `${version}-${hash.slice(0, 12)}`);
}

/** Convenience wrapper around resolvePaths for the real process. */
export function resolvePathsForProcess(
  rootFlag: string | null,
  dataDirFlag: string | null
): ResolvedPaths {
  return resolvePaths({
    platform: process.platform,
    env: process.env,
    homedir: os.homedir(),
    exeDir: path.dirname(process.execPath),
    rootFlag,
    dataDirFlag,
  });
}
