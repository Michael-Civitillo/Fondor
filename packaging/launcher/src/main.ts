import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { browsableUrl, normalizeHost, reachableHost } from "./address.ts";
import { parseArgs, usage, type ParsedArgs } from "./args.ts";
import {
  applyEnvFile,
  ConfigFileError,
  DEFAULT_PORT,
  promptForPassword,
  readConfigFile,
  writeConfigFile,
  type LauncherConfig,
} from "./config.ts";
import { prepareDataDir } from "./datadir.ts";
import { rescueFromOldCopies } from "./rescue.ts";
import { CANCELLED, resolveSettings, type PasswordSource } from "./settings.ts";
import {
  discardDir,
  DISCARD_RETRY_MS,
  ensureExtracted,
  isExtracted,
  markInUse,
  oldCopiesInUse,
  payloadHash,
  pruneOtherVersions,
  resetAppCache,
  type ExtractResult,
} from "./extract.ts";
import {
  findFreePort,
  findRunningInstance,
  generateInstanceToken,
  hopelessBind,
  isOlderVersion,
  isPortAvailable,
  isPortSetAside,
  LOCK_REFRESH_MS,
  machineId,
  machineMarks,
  PORT_FALLBACK_SPAN,
  refreshLock,
  removeOwnLock,
  writeLock,
  type FindDeps,
  type LockRecord,
  type Rival,
  type RunningInstance,
} from "./instance.ts";
import { acquireLock, LockTimeoutError, type HeldLock, type LockOptions } from "./lock.ts";
import {
  anchorPathSettings,
  appDirFor,
  resolvePathsForProcess,
  type AnchoredPath,
  type ResolvedPaths,
} from "./paths.ts";
import { isSea, loadPayload } from "./payload.ts";
import { openBrowser, openerEnvironment, sweepSignInPages } from "./browser.ts";
import {
  applyServerEnv,
  installShutdown,
  maybeRunAsNode,
  startEmbeddedServer,
  stopServing,
  waitUntilReady,
} from "./server.ts";
import { error, info, initLogFile, logFile, plain, warn } from "./log.ts";
import { isLoopbackHost, requestLaunchTicket, signInUrl } from "./signin.ts";
import {
  checkAppDir,
  clearFullCheckRequest,
  fullCheckRequested,
  parseManifest,
  requestFullCheck,
  type CheckMode,
  type ManifestEntry,
} from "./verify.ts";
import { shouldHoldWindow, waitForKey } from "./window.ts";

/** Replaced at build time by packaging/build-launcher.mjs. */
declare const __APP_VERSION__: string;
declare const __PAYLOAD_SHA256__: string;
/** JSON: [path, size, sha256] for every file in the payload. */
declare const __PAYLOAD_MANIFEST__: string;

let manifestEntries: ManifestEntry[] | null = null;
function manifest(): ManifestEntry[] {
  manifestEntries ??= parseManifest(__PAYLOAD_MANIFEST__);
  return manifestEntries;
}
/**
 * Let go of the parsed manifest: two thousand entries that are only wanted
 * for the check before the server starts, and would otherwise be kept for as
 * long as the application runs. It is parsed again if a check is ever needed.
 */
function forgetManifest(): void {
  manifestEntries = null;
}

/**
 * Load the embedded archive, check it is the one this launcher was built
 * with, and unpack it. Scoped to a function so the archive bytes are
 * unreachable — and collectable — the moment extraction finishes.
 */
function extractVerifiedPayload(appDir: string): ExtractResult {
  const payload = loadPayload();
  const actual = payloadHash(payload);
  if (actual !== __PAYLOAD_SHA256__) {
    throw new Error(
      `the application payload does not match this launcher ` +
        `(expected ${__PAYLOAD_SHA256__.slice(0, 12)}, found ${actual.slice(0, 12)}). ` +
        `Run "npm run package" to rebuild both together.`
    );
  }
  return ensureExtracted(payload, appDir);
}

const APP_TITLE = "Fondor Open Admin";
const DEFAULT_HOST = "127.0.0.1";
const READY_TIMEOUT_MS = 60_000;

/** One start at a time per data folder (see run). */
const STARTUP_LOCK = "startup.lock";
/** One unpack or clean-up at a time per application folder. */
const APP_LOCK = "open-admin.lock";
const STARTUP_WAIT_MS = 3 * 60_000;
const APP_LOCK_WAIT_MS = 5 * 60_000;

const EXIT_OK = 0;
const EXIT_USAGE = 2;
const EXIT_PORT_BUSY = 3;
const EXIT_EXTRACT_FAILED = 4;
const EXIT_NOT_READY = 5;
const EXIT_STARTING_ELSEWHERE = 6;
const EXIT_OLDER_COPY_RUNNING = 7;
const EXIT_BAD_SETTINGS = 8;
const EXIT_NOT_APPLIED = 9;
/** Ctrl+C, by custom. */
const EXIT_CANCELLED = 130;

/** How the browser is started: see browser.ts. */
interface BrowserContext {
  /** The environment from before the launcher added its secrets to its own. */
  env: NodeJS.ProcessEnv;
  /** Where a page carrying the sign-in ticket may be written. */
  dataDir: string;
}

/**
 * Open the browser, signed in when that is possible.
 *
 * With automatic sign-in the launcher trades the password it holds for a
 * one-time ticket and opens the browser on the URL that redeems it. If the
 * server won't issue one (single sign-on is enforced, the saved password is
 * out of date, the request fails) the browser opens on the ordinary page and
 * the person signs in as before. Returns whether a ticket was used.
 */
async function openSignedIn(
  host: string,
  port: number,
  password: string,
  autoSignIn: boolean,
  browser: BrowserContext
): Promise<boolean> {
  const url = browsableUrl(host, port);
  const ticket = autoSignIn
    ? await requestLaunchTicket(reachableHost(host), port, password, url)
    : null;
  openBrowser(signInUrl(url, ticket), {
    env: browser.env,
    pageDir: ticket ? browser.dataDir : null,
  });
  return ticket !== null;
}

function printVersion(): void {
  plain(`${APP_TITLE} ${__APP_VERSION__}`);
  plain(`  application payload  ${__PAYLOAD_SHA256__.slice(0, 16)}`);
  plain(`  node runtime         ${process.version}`);
  plain(`  packaged executable  ${isSea() ? "yes" : "no"}`);
}

/**
 * Hold the application folder's lock while `work` runs: unpacking, repairing
 * and clean-up never overlap with another launch doing the same.
 */
async function withAppLock<T>(
  appRoot: string,
  work: () => T,
  options: LockOptions = {}
): Promise<T> {
  fs.mkdirSync(appRoot, { recursive: true });
  const lock = await acquireLock(path.join(appRoot, APP_LOCK), {
    waitMs: APP_LOCK_WAIT_MS,
    onWait: (owner) =>
      info(
        `Another copy of Open Admin${owner ? ` (process ${owner.pid})` : ""} is ` +
          `unpacking the application; waiting for it to finish ...`
      ),
    ...options,
  });
  try {
    return work();
  } finally {
    lock.release();
  }
}

/** Unpack a fresh copy into `appDir` and say so. */
function unpackFresh(appDir: string): string {
  const result = extractVerifiedPayload(appDir);
  if (result.extracted) {
    // Its files may not have reached the disk yet, and a power cut now leaves
    // some with the right size and nothing in them, which the check made
    // before every start does not see. The next start reads them all, once.
    requestFullCheck(result.appDir);
    info(
      `Unpacked ${result.fileCount.toLocaleString("en-US")} application files ` +
        `in ${(result.elapsedMs / 1000).toFixed(1)}s.`
    );
  }
  return result.appDir;
}

/**
 * Make sure a usable copy of this version is unpacked, repairing a damaged or
 * altered one. The app directory is keyed by the payload hash baked in at
 * build time, so a launch that finds it already extracted never touches the
 * embedded archive: no copy out of the executable, no hashing of it, nothing
 * resident afterwards. What is in the folder is checked against the manifest
 * baked in beside that hash instead (verify.ts): every file read and hashed
 * when `mode` is "full", present at the right size otherwise. A missing file
 * is what antivirus quarantine or a half-finished clean-up leaves behind, and
 * it used to stop every start with "Fatal". Called with the application
 * folder's lock held.
 */
function prepareAppDir(
  appDir: string,
  appRoot: string,
  reset: boolean,
  mode: CheckMode,
  spare: readonly string[]
): string {
  if (reset) {
    info("Clearing extracted application files (--reset-app-cache).");
    resetAppCache(appRoot, { spare });
  }
  if (isExtracted(appDir)) {
    const thorough = mode === "full" || fullCheckRequested(appDir);
    const startedAt = Date.now();
    const problem = checkAppDir(appDir, manifest(), thorough ? "full" : "quick");
    if (!problem) {
      if (thorough) {
        info(
          `Checked ${manifest().length.toLocaleString("en-US")} application files against ` +
            `this program in ${((Date.now() - startedAt) / 1000).toFixed(1)}s.`
        );
        clearFullCheckRequest(appDir);
      }
      return appDir;
    }
    warn(
      `The unpacked application in ${appDir} is damaged or has been changed ` +
        `(${problem}). Unpacking a fresh copy ...`
    );
    if (!discardDir(appDir, DISCARD_RETRY_MS)) {
      throw new Error(`the damaged copy in ${appDir} could not be removed`);
    }
  } else {
    // Said before the work, so a slow unpack isn't taken for a hang.
    info("Unpacking the application. This takes a moment the first time ...");
  }
  return unpackFresh(appDir);
}

/**
 * What the command line asked for that a copy already running does not have.
 * It was started before, with the settings of then.
 */
function notApplied(
  args: ParsedArgs,
  running: { host: string; port: number },
  password: string | undefined
): string[] {
  return [
    ...(args.setPassword ? ["--set-password"] : []),
    ...(args.password !== null && args.password !== password ? ["--password"] : []),
    ...(args.port !== null && args.port !== running.port ? ["--port"] : []),
    ...(args.host !== null && normalizeHost(args.host) !== running.host ? ["--host"] : []),
    ...(args.resetAppCache ? ["--reset-app-cache"] : []),
  ];
}

/**
 * Hand the person over to the copy that is running, or say why nothing can be
 * started beside it. Returns the exit code, or null when none is running.
 */
async function handOver(
  running: RunningInstance,
  args: ParsedArgs,
  password: string,
  dataDir: string,
  autoSignIn: boolean,
  browser: BrowserContext
): Promise<number | null> {
  if (running.kind === "none") return null;
  if (running.kind === "unverified") {
    warn(
      `launcher.lock names process ${running.pid} on port ${running.port}, but what ` +
        `answers there is not the copy of Open Admin that wrote it (another program ` +
        `has the port). Nothing is sent to it; starting a new copy instead.`
    );
    return null;
  }
  if (running.kind === "elsewhere") {
    error(
      `Open Admin is running on ${otherComputer(running.computer)} with this same ` +
        `data folder (${dataDir}). Two at once would write over each other's settings.`
    );
    plain(
      `Close it there first. If it is not running there any more, this will work again ` +
        `in a few minutes.`
    );
    return EXIT_STARTING_ELSEWHERE;
  }
  if (running.kind === "silent") {
    error(
      `Open Admin is running already (process ${running.pid}, on port ${running.port}), ` +
        `but does not answer.`
    );
    plain(
      `Give it a moment and try again, or close its window. If process ${running.pid} is ` +
        `some other program, delete ${path.join(dataDir, "launcher.lock")} and start again.`
    );
    return EXIT_STARTING_ELSEWHERE;
  }
  if (running.kind === "older" || isOlderVersion(running.version, __APP_VERSION__)) {
    // Not a second server beside it: both would read and write the same
    // settings, sign-in configuration and audit log. And not its window
    // either: whoever started the new version would take it for that.
    error(
      `An older version of ${APP_TITLE}${
        running.kind === "ours" && running.version ? ` (${running.version})` : ""
      } is still running (process ${running.pid}, at ` +
        `${browsableUrl(running.host, running.port)}).`
    );
    plain("Close its window, then start this one again.");
    return EXIT_OLDER_COPY_RUNNING;
  }

  // "Ours": the server proved it knows the token in the lock file. Only then
  // is the saved password sent anywhere.
  const url = browsableUrl(running.host, running.port);
  info(`Already running at ${url}${args.noBrowser ? "." : " - opening it."}`);
  if (running.version !== __APP_VERSION__) {
    info(`It is version ${running.version}, newer than this one (${__APP_VERSION__}).`);
  }
  const dropped = notApplied(args, running, password);
  if (dropped.length > 0) {
    warn(
      `It was started before, so ${dropped.join(" and ")} had no effect. Close its ` +
        `window first, then start it again with ${dropped.length === 1 ? "that" : "those"}.`
    );
  }
  if (!args.noBrowser) {
    // The other copy is the server; this one can still vouch for the person
    // with the saved password, so a second double-click also lands signed in.
    await openSignedIn(
      running.host,
      running.port,
      password,
      autoSignIn && isLoopbackHost(running.host),
      browser
    );
  }
  return dropped.length > 0 ? EXIT_NOT_APPLIED : EXIT_OK;
}

/** Another server has the data folder now. Stop, and say why. */
async function stepAside(rival: Rival, dataDir: string): Promise<never> {
  stopServing();
  error(
    rival.kind === "elsewhere"
      ? `Open Admin was started on ${otherComputer(rival.computer)} and that one has ` +
          `this data folder now (${dataDir}).`
      : `Another copy of Open Admin (process ${rival.pid}) has this data folder now (${dataDir}).`
  );
  plain("This one has stopped, because two at once would write over each other's settings.");
  return finish(EXIT_STARTING_ELSEWHERE, userArgs.length, "has stopped");
}

/** Another computer by name, which may be the name this one has too. */
function otherComputer(name: string): string {
  return name === os.hostname() ? `another computer that is also called ${name},` : `another computer, ${name},`;
}

/** The lock file as it is, to see whether anybody has written it since. */
function lockAsItIs(lockFile: string): string | null {
  try {
    return `${fs.statSync(lockFile).mtimeMs} ${fs.readFileSync(lockFile, "utf-8")}`;
  } catch {
    return null;
  }
}

interface StartedServer {
  host: string;
  port: number;
  config: LauncherConfig;
  passwordSource: PasswordSource;
  configFile: string;
  appDir: string;
  running: RunningInstance;
  /** Unpacked copies that hold something nobody has brought over. */
  keep: readonly string[];
}

/**
 * Everything from "is it already running?" to "the server is up and the lock
 * file says so", which must not interleave with another launch using the same
 * data folder. Returns an exit code when this run is over.
 */
async function startUnderLock(
  args: ParsedArgs,
  paths: ResolvedPaths,
  host: string,
  autoSignIn: boolean,
  browser: BrowserContext,
  settingsFrom: { envPassword: string; anchored: readonly AnchoredPath[] }
): Promise<StartedServer | number> {
  const configFile = path.join(paths.dataDir, "launcher.json");
  const lockFile = path.join(paths.dataDir, "launcher.lock");
  let stored: Partial<LauncherConfig>;
  try {
    stored = readConfigFile(configFile);
  } catch (e) {
    if (!(e instanceof ConfigFileError)) throw e;
    error(`The settings in ${configFile} can't be read: ${e.message}.`);
    plain(
      "Put that right and start again. If you would rather start afresh, delete the " +
        "file: a new password is then made, and the one in it no longer works."
    );
    return EXIT_BAD_SETTINGS;
  }

  // Someone already started it: hand them the window rather than a port clash.
  const look: FindDeps = {
    reach: reachableHost,
    onSilent: () => info("Open Admin is running already, and busy; waiting for it to answer ..."),
  };
  const lockBefore = lockAsItIs(lockFile);
  const running = await findRunningInstance(lockFile, look);
  const knownPassword = process.env.APP_PASSWORD ?? stored.password ?? args.password ?? "";
  const over = await handOver(running, args, knownPassword, paths.dataDir, autoSignIn, browser);
  if (over !== null) return over;

  // Before anything that could ask a question: nobody should be made to choose
  // a password only to be told afterwards that the port was taken.
  //
  // `preferredPort` is the one that is remembered; `port` is the one this run
  // listens on. They differ only when the preferred port is busy and nobody
  // asked for it by name: a double-click has no command line to add --port to,
  // so that run moves to the next free port rather than refusing to start.
  // The move is not saved, so the usual address comes back once it is free.
  const preferredPort = args.port ?? stored.port ?? DEFAULT_PORT;
  let port = preferredPort;
  const hopeless = await hopelessBind(host, preferredPort);
  if (hopeless) {
    error(hopeless);
    return EXIT_PORT_BUSY;
  }
  if (!(await isPortAvailable(host, preferredPort))) {
    const setAside = await isPortSetAside(host, preferredPort);
    if (args.port !== null) {
      error(
        setAside
          ? `This computer does not let port ${preferredPort} on ${host} be used: its system ` +
              `has set it aside (on Windows, Hyper-V, WSL and Docker do that), or another ` +
              `program holds it. Pick a different --port, or leave the flag off to use the ` +
              `next free one.`
          : `Port ${preferredPort} on ${host} is already in use by another program. ` +
              `Pick a different --port, or leave the flag off to use the next free one.`
      );
      return EXIT_PORT_BUSY;
    }
    const fallback = await findFreePort(host, preferredPort + 1);
    if (fallback === null) {
      error(
        setAside
          ? `This computer does not let port ${preferredPort} on ${host} be used, nor any ` +
              `after it that was tried. Security software can do that. Allow this program ` +
              `there, or pick another port with --port.`
          : `Ports ${preferredPort} to ${preferredPort + PORT_FALLBACK_SPAN} on ${host} are all ` +
              `in use by other programs. Close one of them and start again.`
      );
      return EXIT_PORT_BUSY;
    }
    warn(
      `Port ${preferredPort} is ${
        setAside ? "set aside by this computer's system" : "in use by another program"
      }, so this run uses port ${fallback} instead.`
    );
    if (fs.existsSync(process.env.SSO_CONFIG_PATH ?? path.join(paths.dataDir, "sso.json"))) {
      warn(
        `Single sign-on is set up for the usual address and will not work on ` +
          `port ${fallback}: sign in with the password, or free port ` +
          `${preferredPort} and start again.`
      );
    }
    port = fallback;
  }

  const settings = await resolveSettings(
    {
      portFlag: args.port,
      passwordFlag: args.password,
      setPassword: args.setPassword,
      envPassword: process.env.APP_PASSWORD,
      envPasswordFrom: settingsFrom.envPassword,
      stored,
      port: preferredPort,
      autoSignIn,
      configFile,
    },
    { info, warn, plain, prompt: () => promptForPassword(plain) }
  );
  if (settings === CANCELLED) {
    plain("Cancelled. Nothing was started, and nothing was changed.");
    return EXIT_CANCELLED;
  }
  const { config } = settings;
  if (settings.toSave) {
    try {
      if (!writeConfigFile(configFile, settings.toSave)) {
        warn(
          `${configFile} could not be made private: this drive has no file permissions, ` +
            `so other users of this computer may be able to read the sign-in password in it.`
        );
      }
    } catch (e) {
      warn(`Could not save settings to ${configFile}: ${describe(e)}`);
    }
  }

  const wantedAppDir = appDirFor(paths.appRoot, __APP_VERSION__, __PAYLOAD_SHA256__);
  // Outside the per-user folder (portable mode, --root) other people may be
  // able to write where the application is unpacked: check every file.
  const checkMode: CheckMode = paths.defaultRoot ? "quick" : "full";
  let appDir: string;
  let keep: readonly string[] = [];
  let noLongerInUse = (): void => {};
  try {
    const inUse = args.resetAppCache ? await oldCopiesInUse(paths.appRoot) : [];
    appDir = await withAppLock(paths.appRoot, () => {
      // Before anything there is deleted.
      const rescue = rescueFromOldCopies(paths.appRoot, settingsFrom.anchored, paths.dataDir);
      for (const note of rescue.notes) info(note);
      for (const problem of rescue.problems) warn(problem);
      keep = rescue.keep;
      const ready = prepareAppDir(wantedAppDir, paths.appRoot, args.resetAppCache, checkMode, [
        ...keep,
        ...inUse,
      ]);
      noLongerInUse = markInUse(ready);
      return ready;
    });
  } catch (e) {
    if (e instanceof LockTimeoutError) {
      error(
        `Another copy of Open Admin${e.owner ? ` (process ${e.owner.pid})` : ""} has been ` +
          `unpacking the application for more than ${APP_LOCK_WAIT_MS / 60_000} minutes. ` +
          `Wait for it, or close it, then try again.`
      );
      return EXIT_EXTRACT_FAILED;
    }
    error(`Could not unpack the application into ${wantedAppDir}: ${describe(e)}`);
    error(
      "Check that the folder is writable and that antivirus software isn't " +
        "blocking it, then try again."
    );
    return EXIT_EXTRACT_FAILED;
  }

  // A new secret for every start: the server proves it knows it before a later
  // launch will send it the password (see findRunningInstance).
  const instanceToken = generateInstanceToken();

  // Register cleanup before the server can install handlers of its own.
  let stopped = false;
  installShutdown(() => {
    stopped = true;
    removeOwnLock(lockFile, instanceToken);
    noLongerInUse();
  });

  applyServerEnv({
    appDir,
    dataDir: paths.dataDir,
    host,
    port,
    password: config.password,
    sessionSecret: config.sessionSecret,
    instanceToken,
  });

  const url = browsableUrl(host, port);
  info(`Starting the server on ${url} ...`);
  forgetManifest();
  try {
    startEmbeddedServer(appDir);
  } catch (first) {
    // The server's code failed to load: a file damaged or removed since it was
    // unpacked. Unpack it again, once, rather than failing the same way on
    // every start.
    warn(`The application could not be loaded (${describe(first)}). Unpacking it again ...`);
    try {
      // server.js makes its own folder the working directory first thing, and
      // Windows will not move a folder that is a process's working directory.
      process.chdir(paths.appRoot);
      appDir = await withAppLock(paths.appRoot, () => {
        if (!discardDir(wantedAppDir, DISCARD_RETRY_MS)) {
          throw new Error(`the damaged copy in ${wantedAppDir} could not be removed`);
        }
        return unpackFresh(wantedAppDir);
      });
      startEmbeddedServer(appDir);
    } catch (second) {
      error(`The server could not be started: ${describe(second)}`);
      error(
        "If this keeps happening, antivirus software may be removing the " +
          `application's files: allow ${paths.appRoot} and try again.`
      );
      return EXIT_NOT_READY;
    }
  }

  // The server loads most of itself asynchronously, and exits the process if
  // that fails. If this process ends before the server is ready, the next
  // start reads and hashes every file rather than only counting them.
  let ready = false;
  const startedFrom = appDir;
  process.on("exit", (code) => {
    if (!ready && code !== 0) requestFullCheck(startedFrom);
  });

  try {
    await waitUntilReady(reachableHost(host), port, READY_TIMEOUT_MS);
  } catch (e) {
    error(`The server didn't finish starting: ${describe(e)}`);
    return EXIT_NOT_READY;
  }
  ready = true;

  // On a shared drive another computer may have been starting at the same
  // time. startup.lock does not keep those two apart: it goes by process ids,
  // which mean nothing on another computer.
  if (lockAsItIs(lockFile) !== lockBefore) {
    const meanwhile = await findRunningInstance(lockFile, look);
    if (meanwhile.kind !== "none" && meanwhile.kind !== "unverified") {
      stopServing();
      const code = await handOver(meanwhile, args, config.password, paths.dataDir, autoSignIn, browser);
      return code ?? EXIT_STARTING_ELSEWHERE;
    }
  }

  const lock: LockRecord = {
    pid: process.pid,
    port,
    host,
    startedAt: new Date().toISOString(),
    token: instanceToken,
    computer: os.hostname(),
    machine: machineId(),
    marks: machineMarks(),
    version: __APP_VERSION__,
  };
  writeLock(lockFile, lock);
  const keeping = setInterval(async () => {
    const rival = await refreshLock(lockFile, lock, { reach: reachableHost, stopped: () => stopped });
    if (!rival || stopped) return;
    clearInterval(keeping);
    await stepAside(rival, paths.dataDir);
  }, LOCK_REFRESH_MS);
  keeping.unref();

  return {
    host,
    port,
    config,
    passwordSource: settings.passwordSource,
    configFile,
    appDir,
    running,
    keep,
  };
}

async function run(userArgs: string[]): Promise<number | null> {
  const parsed = parseArgs(userArgs);
  if (parsed.error || !parsed.args) {
    console.error(`Error: ${parsed.error}`);
    console.error("");
    console.error(usage(path.basename(process.execPath)));
    return EXIT_USAGE;
  }
  const args = parsed.args;

  // The browser is started with the environment as it is now, before
  // launcher.env and the server's settings (the password among them) are
  // added to this process's own.
  const browserEnv = openerEnvironment(process.env);

  if (args.help) {
    plain(usage(path.basename(process.execPath)));
    return EXIT_OK;
  }
  if (args.version) {
    printVersion();
    return EXIT_OK;
  }

  const paths = resolvePathsForProcess(args.root, args.dataDir);
  const dataDir = prepareDataDir(paths.dataDir);
  initLogFile(path.join(paths.dataDir, "logs"));

  plain("");
  plain(`${APP_TITLE} ${__APP_VERSION__}  (Node ${process.version})`);
  info(`Data folder: ${paths.dataDir}${paths.portable ? "  (portable mode)" : ""}`);
  for (const note of dataDir.info) info(note);
  for (const note of dataDir.warnings) warn(note);
  sweepSignInPages(paths.dataDir);
  const browser: BrowserContext = { env: browserEnv, dataDir: paths.dataDir };
  if (paths.portableTrigger) {
    const byMarker = path.basename(paths.portableTrigger) === "portable.txt";
    info(
      `Portable mode is on because ${paths.portableTrigger} exists: the application ` +
        `and its data are kept beside this program, in ${paths.root}.` +
        (byMarker ? " Delete portable.txt to keep them in your user profile instead." : "")
    );
  }

  if (args.root && paths.dataDirFromEnv) {
    info(
      "The data is kept there, and not under --root, because OPEN_ADMIN_DATA_DIR says so. " +
        "To keep it anywhere else for this run, add --data-dir."
    );
  }

  const envFile = path.join(paths.dataDir, "launcher.env");
  const fromEnvFile = applyEnvFile(envFile);
  if (fromEnvFile.applied.length > 0) {
    info(`Loaded from launcher.env: ${fromEnvFile.applied.join(", ")}`);
  }
  if (fromEnvFile.refused.length > 0) {
    warn(
      `Ignored in launcher.env: ${fromEnvFile.refused.join(", ")}. Settings that turn off ` +
        `certificate checks or choose code to load or run are not accepted from that ` +
        `file; set them in the environment instead if you really need them.`
    );
  }

  const anchored = anchorPathSettings(process.env, paths.dataDir, paths.appRoot);
  for (const { name, relative, target } of anchored) {
    info(`${name}: "${relative}" is taken as ${target}`);
  }

  const host = normalizeHost(args.host ?? DEFAULT_HOST);
  // Signing the browser in automatically is for the person at this machine.
  // Bound to anything else, the app is being served to other people, and they
  // sign in like anyone else.
  const autoSignIn = !args.noAutoSignIn && isLoopbackHost(host);
  if (!isLoopbackHost(host)) {
    warn(
      `Binding ${host} instead of loopback. Anyone who can reach this machine on ` +
        `the network can reach the app, over plain HTTP. Add the URL people will ` +
        `type to APP_ALLOWED_ORIGINS in launcher.env, or every sign-in is refused ` +
        `as cross-origin.`
    );
  }

  // One start at a time per data folder. Two double-clicks a moment apart used
  // to unpack into, and delete, the same folder at once; now the second waits
  // for the first to finish starting, and then finds it running.
  let startup: HeldLock;
  try {
    startup = await acquireLock(path.join(paths.dataDir, STARTUP_LOCK), {
      waitMs: STARTUP_WAIT_MS,
      onWait: (owner) =>
        info(
          `Another copy of Open Admin${owner ? ` (process ${owner.pid})` : ""} is ` +
            `starting; waiting for it to finish ...`
        ),
    });
  } catch (e) {
    if (!(e instanceof LockTimeoutError)) {
      error(`Nothing can be saved in the data folder ${paths.dataDir}: ${describe(e)}`);
      plain(
        "Make that folder one you can write to, or choose another with --data-dir, and " +
          "start again."
      );
      return EXIT_BAD_SETTINGS;
    }
    error(
      `Another copy of Open Admin${e.owner ? ` (process ${e.owner.pid})` : ""} has been ` +
        `starting for more than ${STARTUP_WAIT_MS / 60_000} minutes. Let it finish, or ` +
        `close it, then try again.`
    );
    return EXIT_STARTING_ELSEWHERE;
  }
  let started: StartedServer | number;
  try {
    started = await startUnderLock(args, paths, host, autoSignIn, browser, {
      envPassword: fromEnvFile.applied.includes("APP_PASSWORD") ? envFile : "the environment",
      anchored,
    });
  } finally {
    startup.release();
  }
  if (typeof started === "number") return started;
  const { port, config } = started;

  const url = browsableUrl(host, port);
  plain("");
  info(`Ready: ${url}`);
  const opening = config.openBrowser && !args.noBrowser;
  const signedIn = opening
    ? await openSignedIn(host, port, config.password, autoSignIn, browser)
    : false;
  plain(
    signedIn
      ? "Your browser is opening, already signed in."
      : started.passwordSource === "environment"
      ? "Sign in with the password given in APP_PASSWORD."
      : `Sign in with the password saved in ${started.configFile}.`
  );
  if (signedIn) {
    // The opener can fail quietly (no desktop, or .html files set to open in
    // something that isn't a browser), and nothing reports back.
    plain(
      started.passwordSource === "environment"
        ? `If no window appears, open ${url} and sign in with the password given in APP_PASSWORD.`
        : `If no window appears, open ${url} and sign in with the password saved in ${started.configFile}.`
    );
  }
  plain("Keep this window open while you work. Closing it, or Ctrl+C, stops Open Admin.");
  plain("");

  // Sign-in pages left by later launches (which exit at once) go too.
  setInterval(() => sweepSignInPages(paths.dataDir), 60_000).unref();

  // Clean up older versions last, once the person has their window: it is
  // the slowest part of an upgrade and nothing waits on it. Skipped when
  // another launch is busy in the folder, and when a copy that could not
  // prove itself may be an older version still running from its own folder.
  if (started.running.kind !== "unverified") {
    try {
      const spare = [...started.keep, ...(await oldCopiesInUse(paths.appRoot))];
      const pruned = await withAppLock(
        paths.appRoot,
        () => pruneOtherVersions(paths.appRoot, started.appDir, { spare }),
        { waitMs: 0, onWait: () => {} }
      );
      if (pruned.length > 0) info(`Removed ${pruned.length} older application copies.`);
    } catch {
      // Next time.
    }
  }

  // Resolve with null: the server owns the process from here.
  return null;
}

function describe(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * Leave with `code`. When the start failed and this looks like a double-click
 * on Windows, the console window is about to vanish along with the only copy
 * of the explanation, so wait for a key first (see window.ts).
 */
async function finish(
  code: number,
  userArgCount: number,
  what = "could not start"
): Promise<never> {
  const hold = shouldHoldWindow({
    platform: process.platform,
    packaged: isSea(),
    stdinIsTTY: Boolean(process.stdin.isTTY),
    stdoutIsTTY: Boolean(process.stdout.isTTY),
    userArgCount,
    exitCode: code,
  });
  if (hold) {
    const log = logFile();
    plain("");
    plain(`${APP_TITLE} ${what}. The reason is shown above.`);
    if (log) plain(`A copy is saved in ${log}`);
    plain("");
    plain("Press any key to close this window.");
    await waitForKey();
  }
  process.exit(code);
}

/**
 * A packaged single-file build has the same argv shape as `node script.js`:
 * [resolved executable, invoked path, ...user arguments]. Verified against a
 * real single-executable build - do not "fix" this to slice(1).
 */
const userArgs = process.argv.slice(2);

// Behave like plain `node script.js` if something re-executes this binary
// with a script path (see server.ts).
if (!maybeRunAsNode(userArgs)) {
  run(userArgs)
    .then((code) => {
      // null: the server is up and owns the process from here.
      if (code !== null) return finish(code, userArgs.length);
    })
    .catch((e: unknown) => {
      error(`Fatal: ${describe(e)}`);
      return finish(1, userArgs.length);
    });
}
