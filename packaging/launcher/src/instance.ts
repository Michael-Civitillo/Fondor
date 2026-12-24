import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { writeFileAtomicSync } from "./fsutil.ts";
import { isLoopbackHost } from "./signin.ts";

/**
 * "Is a copy of this already running?" - answered with a lock file, a check
 * that its process is alive, an HTTP probe, and finally a proof that whatever
 * answers on the port knows the secret this launcher gave the server it
 * started. Without the proof, any program that happened to be listening on the
 * port named in a stale lock file (closing the window leaves one behind, and
 * process ids are reused) was taken for Open Admin and handed the password.
 */

export interface LockRecord {
  pid: number;
  port: number;
  host: string;
  startedAt: string;
  /**
   * The instance token the server was started with (64 hex characters).
   * Absent in locks written by launchers older than the proof check, which
   * therefore never count as ours.
   */
  token: string | null;
  /**
   * The computer it runs on: a process id means nothing on another one that
   * uses the same shared folder. Absent in older locks, as is the version.
   */
  computer?: string | null;
  /**
   * What tells that computer from another one of the same name: the id its
   * system keeps for it, and marks of its network hardware. See thisMachine.
   * Absent in older locks, and where there is nothing to go by.
   */
  machine?: string | null;
  marks?: string[] | null;
  version?: string | null;
}

/** A computer as it can be told from another: see thisMachine. */
export interface Machine {
  id: string | null;
  marks: readonly string[];
}

/**
 * The server writes its lock again this often. A lock from another computer
 * that has not been written for a few of these belongs to a server that is
 * gone, or cut off from the folder.
 */
export const LOCK_REFRESH_MS = 60_000;
const LOCK_FRESH_MS = 3.5 * LOCK_REFRESH_MS;

const TOKEN_RE = /^[0-9a-f]{64}$/;
const MARK_RE = /^[0-9a-f]{16}$/;
const MARKS_KEPT = 16;

/**
 * What tells this computer from another one of the same name. Two laptops
 * fresh out of the box, or two copies of one virtual machine, are called the
 * same, and on a shared drive each would take the other's lock for its own.
 *
 * Neither sign is enough alone. The id is the same in every copy of a disk
 * image. Network hardware comes and goes with a dock, and a laptop on Wi-Fi
 * often shows none of its own. So each counts only as a reason to take two
 * computers for two, never as proof that they are one: see isAnotherMachine.
 * Both are kept as hashes. Neither says anything about the computer.
 */
export function thisMachine(): Machine {
  return { id: machineId(), marks: machineMarks() };
}

const mark = (of: string) => createHash("sha256").update(`open-admin computer ${of}`).digest("hex").slice(0, 16);

/**
 * The id the system keeps for this installation, as the text it is found in:
 * a file on Linux, and the answer of a system tool on macOS and Windows.
 */
function machineIdText(platform: NodeJS.Platform): string {
  const ask = (command: string, args: string[]) =>
    spawnSync(command, args, { encoding: "utf8", timeout: 3000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] })
      .stdout ?? "";
  if (platform === "darwin") return ask("/usr/sbin/ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"]);
  if (platform === "win32") {
    const reg = `${process.env.SystemRoot || "C:\\Windows"}\\System32\\reg.exe`;
    return ask(reg, ["query", "HKLM\\SOFTWARE\\Microsoft\\Cryptography", "/v", "MachineGuid"]);
  }
  for (const file of ["/etc/machine-id", "/var/lib/dbus/machine-id"]) {
    try {
      return fs.readFileSync(file, "utf8");
    } catch {
      // Not every system has one, or lets it be read.
    }
  }
  return "";
}

/** The id in that text, or null: none there, or one that is no id at all. */
export function parseMachineId(platform: NodeJS.Platform, text: string): string | null {
  const found =
    platform === "darwin"
      ? /"IOPlatformUUID"\s*=\s*"([0-9a-f-]{36})"/i.exec(text)?.[1]
      : platform === "win32"
        ? /MachineGuid\s+REG_SZ\s+([0-9a-f-]{32,36})\s*$/im.exec(text)?.[1]
        : /^\s*([0-9a-f]{32})\s*$/i.exec(text)?.[1];
  const id = found?.toLowerCase().replace(/-/g, "");
  // All one digit: what a system says that was never given an id.
  return id && id.length === 32 && !/^(.)\1*$/.test(id) ? id : null;
}

let ownId: string | null | undefined;

/** This computer's id as a hash, or null. Read once: it stays what it is. */
export function machineId(): string | null {
  if (ownId === undefined) {
    try {
      const id = parseMachineId(process.platform, machineIdText(process.platform));
      ownId = id ? mark(`id ${id}`) : null;
    } catch {
      ownId = null;
    }
  }
  return ownId;
}

/**
 * Marks of the network hardware this computer shows right now: the addresses
 * built into it, hashed.
 *
 * Only addresses given by a maker count. One made up by software changes with
 * the network, or is not there the next time. Some that look built in are the
 * same on every computer with the same software or the same chip: that is why
 * a mark in common says nothing.
 */
export function machineMarks(
  interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces()
): string[] {
  const marks = new Set<string>();
  for (const list of Object.values(interfaces)) {
    for (const { internal, mac } of list ?? []) {
      const first = Number.parseInt(mac.slice(0, 2), 16);
      // The second bit of the first byte: set for an address somebody made up.
      if (internal || !/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/i.test(mac) || (first & 2) !== 0) continue;
      if (/^(00:){5}00$/.test(mac)) continue;
      marks.add(mark(mac.toLowerCase()));
    }
  }
  return [...marks].sort().slice(0, MARKS_KEPT);
}

/**
 * Is the computer that wrote this lock another one than `me`, whatever both
 * are called? Yes when both have an id and the ids differ, and yes when both
 * show network hardware and neither shows all that the other does. (A laptop
 * in and out of its dock shows more, or less, of the same.)
 *
 * No is not "the same computer": it is "nothing says otherwise".
 */
function isAnotherMachine(lock: Pick<LockRecord, "machine" | "marks">, me: Machine): boolean {
  if (lock.machine && me.id && lock.machine !== me.id) return true;
  const theirs = lock.marks ?? [];
  const within = (few: readonly string[], many: readonly string[]) => few.every((m) => many.includes(m));
  return theirs.length > 0 && me.marks.length > 0 && !within(theirs, me.marks) && !within(me.marks, theirs);
}

/** A fresh secret for one server start: 32 random bytes, as lower-case hex. */
export function generateInstanceToken(): string {
  return randomBytes(32).toString("hex");
}

export function readLock(file: string): LockRecord | null {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf-8"));
    if (!parsed || typeof parsed !== "object") return null;
    const rec = parsed as Partial<Record<keyof LockRecord, unknown>>;
    if (typeof rec.pid !== "number" || typeof rec.port !== "number") return null;
    return {
      pid: rec.pid,
      port: rec.port,
      host: typeof rec.host === "string" ? rec.host : "127.0.0.1",
      startedAt: typeof rec.startedAt === "string" ? rec.startedAt : "",
      token: typeof rec.token === "string" && TOKEN_RE.test(rec.token) ? rec.token : null,
      computer: typeof rec.computer === "string" && rec.computer ? rec.computer : null,
      machine: typeof rec.machine === "string" && MARK_RE.test(rec.machine) ? rec.machine : null,
      marks: Array.isArray(rec.marks)
        ? rec.marks.filter((m): m is string => typeof m === "string" && MARK_RE.test(m)).slice(0, MARKS_KEPT)
        : null,
      version: typeof rec.version === "string" && rec.version ? rec.version : null,
    };
  } catch {
    return null;
  }
}

const lockText = (record: LockRecord) => `${JSON.stringify(record, null, 2)}\n`;

/**
 * Record the running server. Owner-only: the token in it is what lets a later
 * launch tell this server from an impostor, so anyone who could read it could
 * pass for this server.
 */
export function writeLock(file: string, record: LockRecord): void {
  try {
    writeFileAtomicSync(file, lockText(record), { mode: 0o600 });
  } catch {
    // A missing lock file only costs us the "already running" shortcut.
  }
}

/** Whether the lock file is still the one this process wrote. */
function ownsLock(file: string, token: string | null): boolean {
  const current = readLock(file);
  return current !== null && current.token === token && current.pid === process.pid;
}

/**
 * Remove the lock file, but only if it is the one this process wrote: another
 * copy may have replaced it since (after deciding this one was not its own).
 */
export function removeOwnLock(file: string, token: string): void {
  try {
    if (ownsLock(file, token)) fs.rmSync(file, { force: true });
  } catch {
    // Ignore: best-effort cleanup on the way out.
  }
}

/** Another server that has the data folder now. */
export type Rival = Extract<RunningInstance, { kind: "ours" | "older" | "elsewhere" }>;

/**
 * Write the lock again, so that its age says the server is still there.
 *
 * When the lock is somebody else's by now, that server is returned: this one
 * was asleep, or cut off from a shared drive, while the other was started, and
 * two at once would write over each other's settings. One left behind by a
 * server that has gone since is replaced.
 *
 * Not with writeLock: that waits for antivirus to let go of the file, and here
 * the server would stand still for as long.
 */
export async function refreshLock(
  file: string,
  record: LockRecord,
  deps: FindDeps & { stopped?: () => boolean } = {}
): Promise<Rival | null> {
  const current = readLock(file);
  const isOwn = current?.token === record.token && current?.pid === record.pid;
  const me = deps.machine ?? thisMachine();
  // At this server's own port there can't be another, whatever the lock says.
  const samePlace =
    current?.port === record.port &&
    current.host === record.host &&
    (current.computer ?? record.computer) === record.computer &&
    !isAnotherMachine(current, me);
  if (current && !isOwn && !samePlace) {
    const other = await findRunningInstance(file, deps);
    if (other.kind === "silent") return null; // Busy: asked again next time.
    if (other.kind !== "none" && other.kind !== "unverified") return other;
  }
  // The computer's name is taken anew, and what its hardware shows: a laptop
  // is given another name with another network, and would later look like
  // another computer.
  const text = lockText({
    ...record,
    computer: deps.computer ?? os.hostname(),
    machine: me.id,
    marks: [...me.marks],
  });
  const tmp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await fs.promises.writeFile(tmp, text, { flag: "wx", mode: 0o600 });
    // Stopped while that was written: the lock is gone, and has to stay so.
    if (deps.stopped?.()) fs.rmSync(tmp, { force: true });
    else fs.renameSync(tmp, file);
  } catch {
    // Next time.
    await fs.promises.rm(tmp, { force: true }).catch(() => {});
  }
  return null;
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM means it exists but belongs to someone else.
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** GET the given path; resolves with the status code, or null on any failure. */
export function probeHttp(
  host: string,
  port: number,
  pathname: string,
  timeoutMs: number
): Promise<number | null> {
  return getText(host, port, pathname, timeoutMs).then((r) => (r && r.status > 0 ? r.status : null));
}

const MAX_ANSWER_BYTES = 8192;

/**
 * GET a path and read at most `maxBytes` of the answer. Null on any failure;
 * status 0 when what came back is not HTTP at all.
 */
function getText(
  host: string,
  port: number,
  pathname: string,
  timeoutMs: number,
  maxBytes = MAX_ANSWER_BYTES
): Promise<{ status: number; body: string } | null> {
  return new Promise((resolve) => {
    const req = http.get({ host, port, path: pathname, timeout: timeoutMs }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        if (body.length < maxBytes) body += chunk;
      });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      res.on("error", () => resolve(null));
    });
    req.on("error", (e: NodeJS.ErrnoException) =>
      resolve(e.code?.startsWith("HPE_") ? { status: 0, body: "" } : null)
    );
    req.on("timeout", () => {
      req.destroy();
      resolve(null);
    });
  });
}

/** Must match INSTANCE_PROOF_LABEL in src/lib/launch-tickets.ts. */
export const INSTANCE_PROOF_LABEL = "open-admin-instance-proof:";

/** HMAC-SHA256 keyed by the token (as UTF-8 text) over label + challenge. */
export function expectedProof(token: string, challenge: string): Buffer {
  return createHmac("sha256", Buffer.from(token, "utf8"))
    .update(INSTANCE_PROOF_LABEL + challenge, "utf8")
    .digest();
}

/** Constant-time comparison of a claimed proof (hex) with the expected one. */
export function proofMatches(token: string, challenge: string, claimed: unknown): boolean {
  if (typeof claimed !== "string" || !TOKEN_RE.test(claimed)) return false;
  const expected = expectedProof(token, challenge);
  const actual = Buffer.from(claimed, "hex");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/**
 * What is at a lock's port:
 *   "ours"    the server the lock was written for: it knows the lock's token
 *   "older"   a copy from before tokens, by its sign-in page
 *   "other"   some other program
 *   "silent"  something that takes the connection and gives no answer, which
 *             is what a server does that is busy
 *   "nobody"  nothing listens there
 */
export type AtPort = "ours" | "older" | "other" | "silent" | "nobody";

/** How long one request may take: longer than a server is usually busy at a stretch. */
const ANSWER_TIMEOUT_MS = 5000;

/**
 * Ask once what is at host:port. With a token, by the HMAC of a challenge
 * chosen here, fresh each time, so that an answer seen before is no use.
 * Without one (a lock from 0.2.0 or earlier), by the sign-in page: every
 * version's names the application. Nothing is ever sent on the strength of
 * that, it only tells an older copy from some other program.
 */
export async function askPort(
  host: string,
  port: number,
  token: string | null,
  timeoutMs = ANSWER_TIMEOUT_MS
): Promise<AtPort> {
  const challenge = randomBytes(32).toString("hex");
  const answer = token
    ? await getText(host, port, `/api/auth/launch-ticket?challenge=${challenge}`, timeoutMs)
    : await getText(host, port, "/login", timeoutMs, 512 * 1024);
  if (!answer) return (await acceptsConnections(host, port)) ? "silent" : "nobody";
  // A server that is there and out of order. Not one to start another beside.
  if (answer.status >= 500) return "silent";
  if (!token) return answer.status === 200 && answer.body.includes("Open Admin") ? "older" : "other";
  try {
    const { proof } = JSON.parse(answer.body) as { proof?: unknown };
    return answer.status === 200 && proofMatches(token, challenge, proof) ? "ours" : "other";
  } catch {
    return "other";
  }
}

/** Does anything take a connection at host:port, whether or not it answers? */
function acceptsConnections(host: string, port: number, timeoutMs = 2000): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const done = (taken: boolean) => {
      socket.destroy();
      resolve(taken);
    };
    socket.setTimeout(timeoutMs, () => done(true));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

/** How long a server that is there but busy is given to answer. */
const SILENT_PATIENCE_MS = 20_000;

/** As askPort, again and again while there is no answer: no answer proves nothing. */
async function askPatiently(
  ask: () => Promise<AtPort>,
  patienceMs: number,
  onSilent?: () => void
): Promise<AtPort> {
  const giveUpAt = Date.now() + patienceMs;
  for (let first = true; ; first = false) {
    const found = await ask();
    if (found !== "silent" || Date.now() >= giveUpAt) return found;
    if (first) onSilent?.();
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

export type RunningInstance =
  /** Our own server: safe to send the password to. */
  | { kind: "ours"; pid: number; host: string; port: number; version: string | null }
  /**
   * A server on another computer, with this same data folder on a shared
   * drive. It can't be asked anything from here, only left alone: two servers
   * would write over each other's settings.
   */
  | { kind: "elsewhere"; computer: string }
  /** Its process is there and holds the port, but gives no answer. */
  | { kind: "silent"; pid: number; host: string; port: number }
  /**
   * A copy from before instance tokens (0.2.0 and earlier) that is still
   * running: its lock has no token, its process is alive, and its port
   * answers with Open Admin's sign-in page. It can't be handed anything, and
   * a second server must not be started beside it: the two would share one
   * data folder, and the old one deletes the lock file when it closes.
   */
  | { kind: "older"; pid: number; host: string; port: number }
  /**
   * The lock names a live process and something answers on its port, but it
   * is not the server this lock was written for: another program.
   */
  | { kind: "unverified"; pid: number; host: string; port: number }
  | { kind: "none" };

/**
 * Is a running copy's version from before `than`? One whose lock doesn't say
 * is: it was started by a launcher that did not note it yet.
 */
export function isOlderVersion(version: string | null, than: string): boolean {
  if (version === null) return true;
  const numbers = (v: string) => v.split(/[-+]/)[0].split(".").map(Number);
  const [a, b] = [numbers(version), numbers(than)];
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] < b[i];
  return false;
}

export interface FindDeps {
  isAlive?: (pid: number) => boolean;
  ask?: (host: string, port: number, token: string | null) => Promise<AtPort>;
  /** How long a server that gives no answer is asked again. */
  patienceMs?: number;
  /** Where to reach a server bound to `host` (see address.ts). */
  reach?: (host: string) => string;
  computer?: string;
  /** This computer, as it can be told from another of the same name. */
  machine?: Machine;
  /** Called once when the server is there but takes its time. */
  onSilent?: () => void;
  /** How long ago the lock was last written. */
  lockAgeMs?: (file: string) => number;
  /** When this computer was started, in milliseconds since the epoch. */
  bootedAt?: number;
}

/**
 * How long ago `file` was written, by the clock of the drive it is on. Two
 * computers sharing a folder need not agree on the time, so the file is
 * compared with one written there just now.
 */
function ageOnItsDrive(file: string): number {
  const written = fs.statSync(file).mtimeMs;
  const probe = `${file}.now-${process.pid}-${randomBytes(3).toString("hex")}`;
  let now = Date.now();
  try {
    fs.writeFileSync(probe, "", { flag: "wx", mode: 0o600 });
    now = fs.statSync(probe).mtimeMs;
  } catch {
    // By this computer's clock, then.
  }
  try {
    fs.rmSync(probe, { force: true });
  } catch {
    // Antivirus has it open for a moment. An empty file is all that stays.
  }
  return now - written;
}

/**
 * Has the lock been written in the last few minutes? A date far in the future
 * is as old as one in the past: a stick formatted for Windows keeps the local
 * time without saying which, so another computer reads it hours off.
 */
function isFresh(file: string, deps: FindDeps): boolean {
  try {
    return Math.abs((deps.lockAgeMs ?? ageOnItsDrive)(file)) < LOCK_FRESH_MS;
  } catch (e) {
    // Removed just now: that server has stopped. Anything else tells nothing,
    // and then it is taken to be there.
    return (e as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

/** Longer than a clock is put right by, and shorter than a computer stays off. */
const BOOT_SLACK_MS = 60_000;

/**
 * Whether a lock was left by a server that is gone, although its process id
 * and its port are in use: ids are given out again, mostly after a restart,
 * and other programs take ports too. Asked only when what is there gives no
 * answer.
 */
function isLeftOver(lock: LockRecord, file: string, deps: FindDeps): boolean {
  // Whoever writes a version here also writes the file again every minute.
  if (lock.version && !isFresh(file, deps)) return true;
  const bootedAt = deps.bootedAt ?? Date.now() - os.uptime() * 1000;
  return Date.parse(lock.startedAt) < bootedAt - BOOT_SLACK_MS;
}

/**
 * Is one of our servers already up? The lock file names the port it took,
 * which is what we hand back - a second launch should open the window the
 * first one is serving, whatever port that turned out to be.
 */
export async function findRunningInstance(
  lockFile: string,
  deps: FindDeps = {}
): Promise<RunningInstance> {
  const isAlive = deps.isAlive ?? isProcessAlive;
  const reach = deps.reach ?? ((h: string) => h);
  const ask = deps.ask ?? ((h: string, p: number, t: string | null) => askPort(h, p, t));

  const lock = readLock(lockFile);
  if (!lock) return { kind: "none" };
  const where = { pid: lock.pid, host: lock.host, port: lock.port };
  const found = (): Promise<AtPort> =>
    askPatiently(
      () => ask(reach(lock.host), lock.port, lock.token),
      deps.patienceMs ?? SILENT_PATIENCE_MS,
      deps.onSilent
    );
  const isElsewhere =
    lock.computer !== (deps.computer ?? os.hostname()) ||
    isAnotherMachine(lock, deps.machine ?? thisMachine());
  if (lock.computer && isElsewhere) {
    // A laptop can be named after the network it is on, and shows other
    // hardware in another dock: what counts is whether the server itself
    // answers here.
    if (lock.token && isAlive(lock.pid) && (await found()) === "ours") {
      return { kind: "ours", ...where, version: lock.version ?? null };
    }
    return isFresh(lockFile, deps) ? { kind: "elsewhere", computer: lock.computer } : { kind: "none" };
  }
  if (!isAlive(lock.pid)) return { kind: "none" };
  switch (await found()) {
    case "ours":
      return { kind: "ours", ...where, version: lock.version ?? null };
    case "older":
      return { kind: "older", ...where };
    case "other":
      return { kind: "unverified", ...where };
    case "silent":
      return isLeftOver(lock, lockFile, deps) ? { kind: "none" } : { kind: "silent", ...where };
    case "nobody":
      return { kind: "none" };
  }
}

/**
 * Can we bind host:port? Null when it can be, or the code of what went wrong.
 * Checked up front because Next's standalone server calls process.exit(1) on
 * EADDRINUSE, which would give the user a stack trace instead of "port 3000
 * is busy, try --port 3001".
 */
export function bindProblem(host: string, port: number): Promise<string | null> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", (e: NodeJS.ErrnoException) => resolve(e.code ?? "UNKNOWN"));
    server.once("listening", () => server.close(() => resolve(null)));
    server.listen({ host, port, exclusive: true });
  });
}

export const isPortFree = async (host: string, port: number): Promise<boolean> =>
  (await bindProblem(host, port)) === null;

/** Errors that mean "this address does not exist here", not "it is taken". */
const NO_SUCH_ADDRESS = new Set([
  "EADDRNOTAVAIL",
  "EAFNOSUPPORT",
  "EINVAL",
  "ENOTFOUND",
  "EAI_AGAIN",
]);

/**
 * Why no other port would do either, when that is so: the address is not one
 * of this computer's, or the port is one only an administrator may use. Null
 * when the port is free, or taken, or set aside: Windows answers "access
 * denied" for the ports Hyper-V, WSL and Docker reserve, a hundred at a time
 * and often around 3000, and there the next free one will do.
 */
export async function hopelessBind(
  host: string,
  port: number,
  problem: (host: string, port: number) => Promise<string | null> = bindProblem,
  platform: NodeJS.Platform = process.platform
): Promise<string | null> {
  const code = await problem(host, port);
  if (code === null) return null;
  if (NO_SUCH_ADDRESS.has(code)) {
    return (
      `${host} is not an address of this computer, so nothing can listen on it. Leave ` +
      `--host off to use Open Admin on this computer only, or give 0.0.0.0 to reach it ` +
      `from others.`
    );
  }
  if (code === "EACCES" && platform !== "win32" && port < 1024) {
    return (
      `Port ${port} may not be used by an ordinary program on this computer. Pick one ` +
      `above 1023 with --port.`
    );
  }
  return null;
}

/** Is the port one that this computer lets no program have, rather than one in use? */
export const isPortSetAside = async (host: string, port: number): Promise<boolean> =>
  (await bindProblem(host, port)) === "EACCES";

/**
 * Is anything listening on address:port, or holding it? Both a connection
 * attempt and a trial bind are made: on Windows a program listening on every
 * address can still receive loopback connections while a trial bind of the
 * loopback address alone succeeds. An address this machine does not have (no
 * IPv6, say) holds nothing.
 */
export async function isAddressTaken(address: string, port: number, timeoutMs = 1000): Promise<boolean> {
  const answers = await new Promise<boolean>((resolve) => {
    const socket = net.connect({ host: address, port });
    const done = (taken: boolean) => {
      socket.destroy();
      resolve(taken);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
  if (answers) return true;
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", (e: NodeJS.ErrnoException) => resolve(!NO_SUCH_ADDRESS.has(e.code ?? "")));
    server.once("listening", () => server.close(() => resolve(false)));
    server.listen({ host: address, port, exclusive: true });
  });
}

/**
 * The loopback addresses a browser sent to "localhost" may try, other than
 * the one the server binds. The launcher binds one address but opens
 * "localhost" (single sign-on redirect URIs are registered with that name),
 * and "localhost" may resolve to either.
 */
export function otherLoopbacks(host: string): string[] {
  if (host === "127.0.0.1") return ["::1"];
  if (host === "::1") return ["127.0.0.1"];
  return ["127.0.0.1", "::1"];
}

export interface AvailabilityDeps {
  isFree?: (host: string, port: number) => Promise<boolean>;
  isTaken?: (address: string, port: number) => Promise<boolean>;
}

/**
 * Can this run use host:port? The port must be free to bind and, when the
 * server is for this machine only, nothing else may be listening on the other
 * loopback address at that port: a browser opening "localhost" could reach
 * that program instead, along with the one-time sign-in ticket.
 */
export async function isPortAvailable(
  host: string,
  port: number,
  deps: AvailabilityDeps = {}
): Promise<boolean> {
  const isFree = deps.isFree ?? isPortFree;
  const isTaken = deps.isTaken ?? ((a: string, p: number) => isAddressTaken(a, p));
  if (!(await isFree(host, port))) return false;
  if (!isLoopbackHost(host)) return true;
  for (const other of otherLoopbacks(host)) {
    if (await isTaken(other, port)) return false;
  }
  return true;
}

/** How many busy ports above the usual one are tried before giving up. */
export const PORT_FALLBACK_SPAN = 20;
/** Ports set aside are passed over, up to this many. They come by the hundred. */
const MAX_SET_ASIDE = 2000;

/**
 * The first free port from `first` on, or null when `span` in a row were
 * taken.
 *
 * Someone who double-clicked the executable has no way to act on "start with
 * --port 3001": there is no command line in front of them. When the port they
 * would normally get is busy, the launcher takes the next free one for that
 * run instead. `isFree` and `isSetAside` are injectable for tests.
 */
export async function findFreePort(
  host: string,
  first: number,
  span: number = PORT_FALLBACK_SPAN,
  isFree: (host: string, port: number) => Promise<boolean> = isPortAvailable,
  isSetAside: (host: string, port: number) => Promise<boolean> = isPortSetAside
): Promise<number | null> {
  let taken = 0;
  let setAside = 0;
  for (let port = first; port <= 65535; port++) {
    if (await isFree(host, port)) return port;
    if (await isSetAside(host, port)) setAside++;
    else taken++;
    if (taken >= span || setAside >= MAX_SET_ASIDE) return null;
  }
  return null;
}
