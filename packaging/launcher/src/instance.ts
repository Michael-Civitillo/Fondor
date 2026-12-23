import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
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
  version?: string | null;
}

/**
 * The server writes its lock again this often. A lock from another computer
 * that has not been written for a few of these belongs to a server that is
 * gone, or cut off from the folder.
 */
export const LOCK_REFRESH_MS = 60_000;
const LOCK_FRESH_MS = 3.5 * LOCK_REFRESH_MS;

const TOKEN_RE = /^[0-9a-f]{64}$/;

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
function ownsLock(file: string, token: string): boolean {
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

/**
 * Write the lock again, so that its age says the server is still there. Not
 * with writeLock: that waits for antivirus to let go of the file, and here
 * the server would stand still for as long.
 */
export async function refreshLock(file: string, record: LockRecord): Promise<void> {
  // Gone, or somebody else's by now: leave it so.
  if (!record.token || !ownsLock(file, record.token)) return;
  const tmp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await fs.promises.writeFile(tmp, lockText(record), { flag: "wx", mode: 0o600 });
    await fs.promises.rename(tmp, file);
  } catch {
    // Next time.
    await fs.promises.rm(tmp, { force: true }).catch(() => {});
  }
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
  return getText(host, port, pathname, timeoutMs).then((r) => (r ? r.status : null));
}

/**
 * What is at host:port? "silent" is a program that took the connection and
 * has not answered in time, which is what a server does that is busy;
 * "nobody" is a port nothing listens on.
 */
export type Presence = "answers" | "silent" | "nobody";

export async function presenceAt(
  host: string,
  port: number,
  timeoutMs = 2000
): Promise<Presence> {
  if ((await probeHttp(host, port, "/login", timeoutMs)) !== null) return "answers";
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const done = (presence: Presence) => {
      socket.destroy();
      resolve(presence);
    };
    socket.setTimeout(timeoutMs, () => done("silent"));
    socket.once("connect", () => done("silent"));
    socket.once("error", () => done("nobody"));
  });
}

/** How long a server that is there but busy is given to answer. */
const SILENT_PATIENCE_MS = 20_000;

/** As above, with patience for a server that is busy. */
async function presenceInTime(
  host: string,
  port: number,
  onSilent?: () => void
): Promise<Presence> {
  const giveUpAt = Date.now() + SILENT_PATIENCE_MS;
  for (let first = true; ; first = false) {
    const presence = await presenceAt(host, port);
    if (presence !== "silent" || Date.now() >= giveUpAt) return presence;
    if (first) onSilent?.();
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

const MAX_ANSWER_BYTES = 8192;

/** GET a path and read at most `maxBytes` of the answer. Null on any failure. */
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
    req.on("error", () => resolve(null));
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
 * Does the server on host:port know `token`? It is asked for the HMAC of a
 * challenge chosen here, fresh each time, so an answer seen before is no use.
 */
export async function verifyInstance(
  host: string,
  port: number,
  token: string,
  timeoutMs = 2000
): Promise<boolean> {
  if (!TOKEN_RE.test(token)) return false;
  const challenge = randomBytes(32).toString("hex");
  const answer = await getText(
    host,
    port,
    `/api/auth/launch-ticket?challenge=${challenge}`,
    timeoutMs
  );
  if (!answer || answer.status !== 200) return false;
  try {
    return proofMatches(token, challenge, (JSON.parse(answer.body) as { proof?: unknown }).proof);
  } catch {
    return false;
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
 * Does host:port answer with Open Admin's sign-in page? Every version's page
 * names the application. Used only to tell an older copy from some other
 * program; nothing is ever sent on the strength of it.
 */
export async function looksLikeOpenAdmin(
  host: string,
  port: number,
  timeoutMs = 2000
): Promise<boolean> {
  const answer = await getText(host, port, "/login", timeoutMs, 512 * 1024);
  return answer !== null && answer.status === 200 && answer.body.includes("Open Admin");
}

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
  probe?: (host: string, port: number) => Promise<Presence>;
  verify?: (host: string, port: number, token: string) => Promise<boolean>;
  /** Is what answers there Open Admin's sign-in page? */
  recognise?: (host: string, port: number) => Promise<boolean>;
  /** Where to reach a server bound to `host` (see address.ts). */
  reach?: (host: string) => string;
  computer?: string;
  /** Called once when the server is there but takes its time. */
  onSilent?: () => void;
  /** How long ago the lock was last written. */
  lockAgeMs?: (file: string) => number;
}

/**
 * How long ago `file` was written, by the clock of the drive it is on. Two
 * computers sharing a folder need not agree on the time, so the file is
 * compared with one written there just now.
 */
function ageOnItsDrive(file: string): number {
  const written = fs.statSync(file).mtimeMs;
  const probe = `${file}.now-${process.pid}-${randomBytes(3).toString("hex")}`;
  try {
    fs.writeFileSync(probe, "", { flag: "wx", mode: 0o600 });
    return fs.statSync(probe).mtimeMs - written;
  } catch {
    return Date.now() - written;
  } finally {
    fs.rmSync(probe, { force: true });
  }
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
  const probe =
    deps.probe ?? ((h: string, p: number) => presenceInTime(h, p, deps.onSilent));
  const verify = deps.verify ?? ((h: string, p: number, t: string) => verifyInstance(h, p, t));
  const recognise = deps.recognise ?? ((h: string, p: number) => looksLikeOpenAdmin(h, p));
  const reach = deps.reach ?? ((h: string) => h);

  const lock = readLock(lockFile);
  if (!lock) return { kind: "none" };
  const where = { pid: lock.pid, host: lock.host, port: lock.port };
  if (lock.computer && lock.computer !== (deps.computer ?? os.hostname())) {
    // A laptop can be named after the network it is on: what counts is
    // whether the server itself answers here.
    if (
      lock.token &&
      isAlive(lock.pid) &&
      (await verify(reach(lock.host), lock.port, lock.token))
    ) {
      return { kind: "ours", ...where, version: lock.version ?? null };
    }
    let age = Infinity;
    try {
      age = (deps.lockAgeMs ?? ageOnItsDrive)(lockFile);
    } catch {
      // Removed just now: it has stopped.
    }
    return age < LOCK_FRESH_MS ? { kind: "elsewhere", computer: lock.computer } : { kind: "none" };
  }
  if (!isAlive(lock.pid)) return { kind: "none" };
  const host = reach(lock.host);
  const presence = await probe(host, lock.port);
  if (presence === "nobody") return { kind: "none" };
  if (presence === "silent") return { kind: "silent", ...where };
  if (lock.token) {
    return (await verify(host, lock.port, lock.token))
      ? { kind: "ours", ...where, version: lock.version ?? null }
      : { kind: "unverified", ...where };
  }
  // No token: the lock was written by a version from before tokens. If its
  // server is still there, that is an older copy still running.
  return (await recognise(host, lock.port))
    ? { kind: "older", ...where }
    : { kind: "unverified", ...where };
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
 * when the port is free, or merely taken.
 */
export async function hopelessBind(host: string, port: number): Promise<string | null> {
  const code = await bindProblem(host, port);
  if (code === null) return null;
  if (NO_SUCH_ADDRESS.has(code)) {
    return (
      `${host} is not an address of this computer, so nothing can listen on it. Leave ` +
      `--host off to use Open Admin on this computer only, or give 0.0.0.0 to reach it ` +
      `from others.`
    );
  }
  if (code === "EACCES") {
    return (
      `Port ${port} may not be used by an ordinary program on this computer. Pick one ` +
      `above 1023 with --port.`
    );
  }
  return null;
}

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

/** How many ports above a busy one are tried before giving up. */
export const PORT_FALLBACK_SPAN = 20;

/**
 * The first free port in `first .. first + span - 1`, or null when every one
 * is taken.
 *
 * Someone who double-clicked the executable has no way to act on "start with
 * --port 3001": there is no command line in front of them. When the port they
 * would normally get is busy, the launcher takes the next free one for that
 * run instead. `isFree` is injectable for tests.
 */
export async function findFreePort(
  host: string,
  first: number,
  span: number = PORT_FALLBACK_SPAN,
  isFree: (host: string, port: number) => Promise<boolean> = isPortAvailable
): Promise<number | null> {
  const last = Math.min(first + span - 1, 65535);
  for (let port = first; port <= last; port++) {
    if (await isFree(host, port)) return port;
  }
  return null;
}
