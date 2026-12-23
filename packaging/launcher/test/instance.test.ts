import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, describe, it, mock } from "node:test";
import {
  askPort,
  type AtPort,
  expectedProof,
  type FindDeps,
  findFreePort,
  findRunningInstance,
  generateInstanceToken,
  hopelessBind,
  INSTANCE_PROOF_LABEL,
  isAddressTaken,
  isOlderVersion,
  isPortAvailable,
  isPortFree,
  LOCK_REFRESH_MS,
  type LockRecord,
  otherLoopbacks,
  PORT_FALLBACK_SPAN,
  proofMatches,
  readLock,
  refreshLock,
  removeOwnLock,
  writeLock,
} from "../src/instance.ts";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "launcher-instance-test-"));
after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

/** Listen on a free loopback port; resolves with the server and its port. */
async function listen(
  handler: http.RequestListener
): Promise<{ server: http.Server; port: number; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as net.AddressInfo).port;
  return {
    server,
    port,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

/** What src/lib/launch-tickets.ts computes, written out independently. */
function serverSideProof(token: string, challenge: string): string {
  return createHmac("sha256", token).update(INSTANCE_PROOF_LABEL + challenge).digest("hex");
}

/** A stand-in for the app: answers /login, and the proof for `token` if given. */
function fakeApp(token: string | null, seen: string[] = []) {
  return (req: http.IncomingMessage, res: http.ServerResponse) => {
    seen.push(`${req.method} ${req.url}`);
    const url = new URL(req.url ?? "/", "http://x");
    if (url.pathname === "/login") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<html>sign in</html>");
      return;
    }
    if (url.pathname === "/api/auth/launch-ticket" && req.method === "GET" && token) {
      const challenge = url.searchParams.get("challenge") ?? "";
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ proof: serverSideProof(token, challenge) }));
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end('{"error":"Not found"}');
  };
}

describe("instance token and proof", () => {
  it("generates a fresh 64-character lower-case hex token each time", () => {
    const a = generateInstanceToken();
    assert.match(a, /^[0-9a-f]{64}$/);
    assert.notEqual(a, generateInstanceToken());
  });

  it("computes the same proof as the server: HMAC-SHA256 keyed by the token text", () => {
    const token = generateInstanceToken();
    const challenge = "ab".repeat(32);
    assert.equal(expectedProof(token, challenge).toString("hex"), serverSideProof(token, challenge));
    assert.equal(proofMatches(token, challenge, serverSideProof(token, challenge)), true);
  });

  it("rejects a proof made with another token, for another challenge, or malformed", () => {
    const token = generateInstanceToken();
    const challenge = "cd".repeat(32);
    assert.equal(proofMatches(token, challenge, serverSideProof(generateInstanceToken(), challenge)), false);
    assert.equal(proofMatches(token, challenge, serverSideProof(token, "ef".repeat(32))), false);
    for (const junk of [undefined, null, 42, "", "zz".repeat(32), "ab".repeat(31), "AB".repeat(32)]) {
      assert.equal(proofMatches(token, challenge, junk), false, `accepted ${String(junk)}`);
    }
  });
});

describe("launcher.lock", () => {
  const record = (overrides: Partial<LockRecord> = {}): LockRecord => ({
    pid: process.pid,
    port: 3000,
    host: "127.0.0.1",
    startedAt: "2026-01-01T00:00:00.000Z",
    token: generateInstanceToken(),
    computer: "front-desk",
    version: "1.2.3",
    ...overrides,
  });

  it("round-trips the record, token included", () => {
    const file = path.join(tmpRoot, "round-trip.lock");
    const written = record();
    writeLock(file, written);
    assert.deepEqual(readLock(file), written);
  });

  it("is readable by its owner only", { skip: process.platform === "win32" }, () => {
    const file = path.join(tmpRoot, "mode.lock");
    writeLock(file, record());
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  });

  it("reads a lock from an older launcher, or with a malformed token, as having no token", () => {
    const file = path.join(tmpRoot, "old.lock");
    fs.writeFileSync(file, JSON.stringify({ pid: 1, port: 3000, host: "127.0.0.1", startedAt: "" }));
    assert.equal(readLock(file)?.token, null);
    fs.writeFileSync(file, JSON.stringify({ pid: 1, port: 3000, token: "not-hex" }));
    assert.equal(readLock(file)?.token, null);
  });

  it("removes the lock only when it is this process's own", () => {
    const file = path.join(tmpRoot, "own.lock");
    const mine = record();
    writeLock(file, mine);
    removeOwnLock(file, generateInstanceToken());
    assert.ok(fs.existsSync(file), "removed a lock carrying another token");
    writeLock(file, { ...mine, pid: process.pid + 100000 });
    removeOwnLock(file, mine.token ?? "");
    assert.ok(fs.existsSync(file), "removed a lock written by another process");
    writeLock(file, mine);
    removeOwnLock(file, mine.token ?? "");
    assert.equal(fs.existsSync(file), false);
  });
});

describe("askPort", () => {
  it("accepts a server that knows the token, with a fresh challenge every time", async () => {
    const token = generateInstanceToken();
    const seen: string[] = [];
    const app = await listen(fakeApp(token, seen));
    try {
      assert.equal(await askPort("127.0.0.1", app.port, token), "ours");
      assert.equal(await askPort("127.0.0.1", app.port, token), "ours");
      const challenges = seen.map((s) => new URL(s.split(" ")[1], "http://x").searchParams.get("challenge"));
      assert.equal(challenges.length, 2);
      assert.notEqual(challenges[0], challenges[1]);
      for (const c of challenges) assert.match(c ?? "", /^[0-9a-f]{64}$/);
    } finally {
      await app.close();
    }
  });

  it("refuses a server that answers with another token's proof, a 404 or junk", async () => {
    const token = generateInstanceToken();
    const junk = (body: string): http.RequestListener => (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(body);
    };
    for (const handler of [
      fakeApp(generateInstanceToken()),
      fakeApp(null),
      junk("not json"),
      junk("null"),
      junk('{"proof":true}'),
    ]) {
      const app = await listen(handler);
      try {
        assert.equal(await askPort("127.0.0.1", app.port, token), "other");
      } finally {
        await app.close();
      }
    }
  });

  it("knows a copy from before tokens by its sign-in page", async () => {
    const page = (title: string): http.RequestListener => (req, res) => {
      res.writeHead(req.url === "/login" ? 200 : 404, { "content-type": "text/html" });
      res.end(`<html><head><title>${title}</title></head></html>`);
    };
    const old = await listen(page("Google Workspace Open Admin"));
    const other = await listen(page("Some other dev server"));
    assert.equal(await askPort("127.0.0.1", old.port, null), "older");
    assert.equal(await askPort("127.0.0.1", other.port, null), "other");
    await old.close();
    await other.close();
  });

  it("tells a server that gives no answer, or a broken one, from nobody being there", async () => {
    const token = generateInstanceToken();
    const quiet = net.createServer((socket) => socket.resume());
    await new Promise<void>((resolve) => quiet.listen(0, "127.0.0.1", resolve));
    const { port } = quiet.address() as net.AddressInfo;
    assert.equal(await askPort("127.0.0.1", port, token, 200), "silent");
    await new Promise((resolve) => quiet.close(resolve));
    assert.equal(await askPort("127.0.0.1", port, token, 200), "nobody");
    const broken = await listen((_req, res) => {
      res.writeHead(500);
      res.end("Internal Server Error");
    });
    assert.equal(await askPort("127.0.0.1", broken.port, token), "silent");
    await broken.close();
    // No web server at all, so not one of ours that is busy.
    const greeter = net.createServer((socket) => {
      socket.on("error", () => {}).resume().end("220 mail.example.com ESMTP\r\n");
    });
    await new Promise<void>((resolve) => greeter.listen(0, "127.0.0.1", resolve));
    assert.equal(await askPort("127.0.0.1", (greeter.address() as net.AddressInfo).port, token), "other");
    await new Promise((resolve) => greeter.close(resolve));
  });
});

describe("findRunningInstance", () => {
  const token = generateInstanceToken();
  const lockAt = (name: string, rec: Partial<LockRecord>) => {
    const file = path.join(tmpRoot, name);
    fs.writeFileSync(file, JSON.stringify({ pid: 1234, port: 3000, host: "127.0.0.1", token, ...rec }));
    return file;
  };
  const where = { pid: 1234, host: "127.0.0.1", port: 3000 };
  /** A live process, with this at its port. */
  const finds = (...found: AtPort[]): FindDeps => ({
    isAlive: () => true,
    patienceMs: 0,
    ask: async () => (found.length > 1 ? found.shift()! : found[0]),
  });

  it("finds nothing without a lock, with a dead process, or when nothing answers", async () => {
    assert.deepEqual(await findRunningInstance(path.join(tmpRoot, "absent.lock")), { kind: "none" });
    const file = lockAt("dead.lock", {});
    assert.deepEqual(await findRunningInstance(file, { ...finds("ours"), isAlive: () => false }), { kind: "none" });
    assert.deepEqual(await findRunningInstance(file, finds("nobody")), { kind: "none" });
  });

  it("goes by what the lock's port turns out to be", async () => {
    const file = lockAt("kinds.lock", { version: "1.2.3" });
    assert.deepEqual(await findRunningInstance(file, finds("ours")), { kind: "ours", ...where, version: "1.2.3" });
    assert.deepEqual(await findRunningInstance(file, finds("other")), { kind: "unverified", ...where });
    const old = lockAt("old-version.lock", { token: null });
    const asked: unknown[] = [];
    const deps: FindDeps = {
      ...finds("older"),
      ask: async (_h, _p, t) => {
        asked.push(t);
        return "older";
      },
    };
    assert.deepEqual(await findRunningInstance(old, deps), { kind: "older", ...where });
    assert.deepEqual(asked, [null]);
  });

  it("gives a busy server time, and never takes silence for another program", async () => {
    const file = lockAt("busy.lock", { version: "1.2.3" });
    let told = 0;
    const waiting = { patienceMs: 5000, onSilent: () => told++ };
    const found = await findRunningInstance(file, { ...finds("silent", "silent", "ours"), ...waiting });
    assert.equal(found.kind, "ours");
    assert.equal(told, 1);
    assert.deepEqual(await findRunningInstance(file, finds("silent")), { kind: "silent", ...where });
  });

  it("does not wait for ever for a lock whose process id and port others have now", async () => {
    // Every version that notes itself in the lock writes it again each minute.
    const left = lockAt("left-over.lock", { version: "1.2.3" });
    const old = new Date(Date.now() - 5 * LOCK_REFRESH_MS);
    fs.utimesSync(left, old, old);
    assert.equal((await findRunningInstance(left, finds("silent"))).kind, "none");
    // One that doesn't, from before this computer was last started.
    const startedAt = new Date(Date.now() - 3600_000).toISOString();
    const before = lockAt("before-boot.lock", { startedAt });
    assert.equal((await findRunningInstance(before, { ...finds("silent"), bootedAt: Date.now() - 60_000 })).kind, "none");
    assert.equal((await findRunningInstance(before, { ...finds("silent"), bootedAt: Date.now() - 7200_000 })).kind, "silent");
  });

  it("with a stale lock naming a live process, never takes another program for itself", async () => {
    // The case that used to hand over the password: the process in the lock
    // is alive (here, this test) and some other program answers on its port.
    const seen: string[] = [];
    const other = await listen(fakeApp(null, seen));
    try {
      const file = lockAt("stale.lock", { pid: process.pid, port: other.port });
      assert.equal((await findRunningInstance(file)).kind, "unverified");
      assert.ok(seen.every((s) => s.startsWith("GET ")), `sent more than reads: ${seen.join(", ")}`);
    } finally {
      await other.close();
    }
  });

  it("recognises the real thing end to end, also when it is busy at first", async () => {
    let busy = true;
    const app = fakeApp(token);
    const held: Array<() => void> = [];
    const server = await listen((req, res) => (busy ? void held.push(() => app(req, res)) : app(req, res)));
    setTimeout(() => {
      busy = false;
      held.forEach((answer) => answer());
    }, 300);
    try {
      const file = lockAt("real.lock", { pid: process.pid, port: server.port, computer: os.hostname(), version: "1.2.3" });
      assert.deepEqual(await findRunningInstance(file), {
        kind: "ours",
        pid: process.pid,
        host: "127.0.0.1",
        port: server.port,
        version: "1.2.3",
      });
    } finally {
      await server.close();
    }
  });

  describe("with a lock from another computer", () => {
    const here = { computer: "back-office", isAlive: () => false };

    it("leaves it alone when it has lately been written", async () => {
      const file = lockAt("shared.lock", { computer: "front-desk" });
      assert.deepEqual(await findRunningInstance(file, here), { kind: "elsewhere", computer: "front-desk" });
      assert.deepEqual(fs.readdirSync(tmpRoot).filter((n) => n.startsWith("shared.lock.")), []);
    });

    it("takes one from hours ago, or hours ahead, for left over", async () => {
      const file = lockAt("old-shared.lock", { computer: "front-desk" });
      for (const minutes of [-10, 10, 120]) {
        const when = new Date(Date.now() + minutes * 60_000);
        fs.utimesSync(file, when, when);
        assert.equal((await findRunningInstance(file, here)).kind, "none", `${minutes} minutes from now`);
      }
    });

    it("leaves it alone when its age can't be told, or the file made to tell it can't go", async () => {
      const file = lockAt("odd-shared.lock", { computer: "front-desk" });
      const fails = (code: string) => () => {
        throw Object.assign(new Error(code), { code });
      };
      assert.equal((await findRunningInstance(file, { ...here, lockAgeMs: fails("EIO") })).kind, "elsewhere");
      assert.equal((await findRunningInstance(file, { ...here, lockAgeMs: fails("ENOENT") })).kind, "none");
      const held = mock.method(fs, "rmSync", fails("EBUSY"));
      const found = await findRunningInstance(file, here);
      held.mock.restore();
      assert.equal(found.kind, "elsewhere");
    });

    it("knows its own when the computer has only been renamed", async () => {
      const file = lockAt("renamed.lock", { computer: "laptop.home", version: "1.0.0" });
      const found = await findRunningInstance(file, { ...finds("silent", "ours"), patienceMs: 5000, computer: "laptop.office" });
      assert.deepEqual(found, { kind: "ours", ...where, version: "1.0.0" });
    });
  });
});

describe("isOlderVersion", () => {
  it("goes by number, and takes a lock that doesn't say for an old one", () => {
    assert.equal(isOlderVersion("1.9.0", "1.10.0"), true);
    assert.equal(isOlderVersion("1.10.0", "1.9.9"), false);
    assert.equal(isOlderVersion("1.2.3", "1.2.3"), false);
    assert.equal(isOlderVersion("0.9.9", "1.0.0-beta.1"), true);
    assert.equal(isOlderVersion(null, "1.0.0"), true);
  });
});

describe("refreshLock", () => {
  const mine: LockRecord = {
    pid: process.pid,
    port: 1,
    host: "127.0.0.1",
    startedAt: new Date().toISOString(),
    token: generateInstanceToken(),
    computer: "here",
    version: "1.0.0",
  };
  const other: LockRecord = { ...mine, pid: 4242, port: 2, token: generateInstanceToken() };
  const setUp = (name: string, record: LockRecord | null) => {
    const file = path.join(tmpRoot, `refresh-${name}.lock`);
    if (record) fs.writeFileSync(file, JSON.stringify(record));
    return file;
  };
  const deps = (found: AtPort, alive = true): FindDeps => ({
    computer: "here",
    isAlive: () => alive,
    ask: async () => found,
    patienceMs: 0,
  });

  it("keeps its own lock fresh, under the name the computer has now", async () => {
    const file = setUp("own", mine);
    fs.utimesSync(file, new Date(0), new Date(0));
    assert.equal(await refreshLock(file, mine, { computer: "here.office" }), null);
    assert.ok(Date.now() - fs.statSync(file).mtimeMs < 60_000);
    assert.deepEqual(readLock(file), { ...mine, computer: "here.office" });
    assert.deepEqual(fs.readdirSync(tmpRoot).filter((n) => n.startsWith("refresh-own.lock.")), []);
  });

  it("says who has the data folder now, and leaves that lock alone", async () => {
    const taken = setUp("taken", other);
    assert.deepEqual(await refreshLock(taken, mine, deps("ours")), {
      kind: "ours",
      pid: 4242,
      host: "127.0.0.1",
      port: 2,
      version: "1.0.0",
    });
    assert.deepEqual(readLock(taken), other);
    const elsewhere = setUp("elsewhere", { ...other, computer: "there" });
    assert.deepEqual(await refreshLock(elsewhere, mine, deps("nobody", false)), { kind: "elsewhere", computer: "there" });
    assert.equal(readLock(elsewhere)?.computer, "there");
    // Busy: neither one nor the other yet.
    const busy = setUp("busy", other);
    assert.equal(await refreshLock(busy, mine, deps("silent")), null);
    assert.equal(readLock(busy)?.pid, 4242);
  });

  it("takes back the lock of a server that is gone, and one that was deleted", async () => {
    for (const [name, left, found] of [
      ["dead", other, deps("nobody", false)],
      ["reused", other, deps("other")],
      // This server has that port: whoever is meant is not there any more.
      ["same-port", { ...other, port: mine.port }, deps("older")],
      ["deleted", null, deps("nobody", false)],
    ] as const) {
      const file = setUp(name, left);
      assert.equal(await refreshLock(file, mine, found), null, name);
      assert.equal(readLock(file)?.token, mine.token, name);
    }
  });

  it("does not bring the lock back once the server is stopping", async () => {
    const file = setUp("stopping", null);
    await refreshLock(file, mine, { ...deps("nobody"), stopped: () => true });
    assert.deepEqual(fs.readdirSync(tmpRoot).filter((n) => n.startsWith("refresh-stopping")), []);
  });
});

describe("hopelessBind", () => {
  it("knows an address that isn't here from a port that is taken", async () => {
    assert.match((await hopelessBind("203.0.113.7", 3506)) ?? "", /not an address of this computer/);
    assert.match((await hopelessBind("no-such-name.invalid", 3506)) ?? "", /not an address of this computer/);
    const app = await listen(fakeApp(null));
    assert.equal(await hopelessBind("127.0.0.1", app.port), null);
    await app.close();
    assert.equal(await hopelessBind("127.0.0.1", app.port), null);
  });

  it("gives up on a port only an administrator may use, but not on one that is set aside", async () => {
    const refused = async () => "EACCES";
    assert.match((await hopelessBind("127.0.0.1", 80, refused, "linux")) ?? "", /above 1023/);
    // Windows says the same of ports Hyper-V has reserved: the next will do.
    assert.equal(await hopelessBind("127.0.0.1", 3000, refused, "win32"), null);
    assert.equal(await hopelessBind("127.0.0.1", 80, refused, "win32"), null);
    assert.equal(await hopelessBind("127.0.0.1", 3000, refused, "darwin"), null);
  });
});

describe("isPortAvailable", () => {
  const free = async () => true;

  it("also checks the other loopback address when the server is for this machine", async () => {
    const asked: string[] = [];
    const isTaken = async (address: string) => {
      asked.push(address);
      return address === "::1";
    };
    assert.equal(await isPortAvailable("127.0.0.1", 3000, { isFree: free, isTaken }), false);
    assert.deepEqual(asked, ["::1"]);
    assert.equal(await isPortAvailable("::1", 3000, { isFree: free, isTaken: async () => false }), true);
  });

  it("checks both loopback addresses for localhost, and neither for another address", async () => {
    assert.deepEqual(otherLoopbacks("localhost"), ["127.0.0.1", "::1"]);
    assert.deepEqual(otherLoopbacks("::1"), ["127.0.0.1"]);
    let asked = 0;
    const isTaken = async () => {
      asked++;
      return true;
    };
    assert.equal(await isPortAvailable("0.0.0.0", 3000, { isFree: free, isTaken }), true);
    assert.equal(await isPortAvailable("192.168.1.10", 3000, { isFree: free, isTaken }), true);
    assert.equal(asked, 0);
  });

  it("is false when the port itself cannot be bound", async () => {
    assert.equal(
      await isPortAvailable("127.0.0.1", 3000, { isFree: async () => false, isTaken: async () => false }),
      false
    );
  });

  it("sees a real listener, and treats an address this machine lacks as holding nothing", async () => {
    const holder = net.createServer();
    await new Promise<void>((resolve) => holder.listen(0, "127.0.0.1", resolve));
    const port = (holder.address() as net.AddressInfo).port;
    try {
      assert.equal(await isAddressTaken("127.0.0.1", port), true);
    } finally {
      await new Promise((resolve) => holder.close(resolve));
    }
    assert.equal(await isAddressTaken("127.0.0.1", port), false);
    // TEST-NET-1 is never configured on a real interface.
    assert.equal(await isAddressTaken("192.0.2.1", port, 300), false);
  });

  it("refuses a port when another program listens on ::1 there", async (t) => {
    const holder = net.createServer();
    const listening = await new Promise<boolean>((resolve) => {
      holder.once("error", () => resolve(false));
      holder.listen(0, "::1", () => resolve(true));
    });
    if (!listening) {
      t.skip("no IPv6 loopback on this machine");
      return;
    }
    const port = (holder.address() as net.AddressInfo).port;
    try {
      assert.equal(await isPortFree("127.0.0.1", port), true, "precondition: 127.0.0.1 is free");
      assert.equal(await isPortAvailable("127.0.0.1", port), false);
    } finally {
      await new Promise((resolve) => holder.close(resolve));
    }
  });
});

/** A probe that reports the given ports as taken and records what it was asked. */
function probe(busy: number[]) {
  const asked: number[] = [];
  const isFree = async (_host: string, port: number) => {
    asked.push(port);
    return !busy.includes(port);
  };
  return { asked, isFree };
}

describe("findFreePort", () => {
  it("returns the first port when it is free", async () => {
    const { asked, isFree } = probe([]);
    assert.equal(await findFreePort("127.0.0.1", 3001, 20, isFree), 3001);
    assert.deepEqual(asked, [3001]);
  });

  it("skips busy ports in order", async () => {
    const { asked, isFree } = probe([3001, 3002]);
    assert.equal(await findFreePort("127.0.0.1", 3001, 20, isFree), 3003);
    assert.deepEqual(asked, [3001, 3002, 3003]);
  });

  it("gives up after the span rather than scanning forever", async () => {
    const { asked, isFree } = probe([3001, 3002, 3003]);
    assert.equal(await findFreePort("127.0.0.1", 3001, 3, isFree), null);
    assert.deepEqual(asked, [3001, 3002, 3003]);
  });

  it("tries PORT_FALLBACK_SPAN ports when no span is given", async () => {
    const { asked, isFree } = probe(Array.from({ length: 200 }, (_, i) => 3001 + i));
    assert.equal(await findFreePort("127.0.0.1", 3001, undefined, isFree), null);
    assert.equal(asked.length, PORT_FALLBACK_SPAN);
  });

  it("passes over ports that are set aside, however many come together", async () => {
    const asked: number[] = [];
    const isFree = async (_host: string, port: number) => {
      asked.push(port);
      return port === 3205;
    };
    const isSetAside = async (_host: string, port: number) => port < 3200;
    assert.equal(await findFreePort("127.0.0.1", 3001, 20, isFree, isSetAside), 3205);
    assert.equal(asked.length, 205);
    // A computer that lets no port be used at all.
    assert.equal(await findFreePort("127.0.0.1", 3001, 20, async () => false, async () => true), null);
  });

  it("never probes past the last valid port", async () => {
    const { asked, isFree } = probe([65534, 65535]);
    assert.equal(await findFreePort("127.0.0.1", 65534, 20, isFree), null);
    assert.deepEqual(asked, [65534, 65535]);
  });

  it("finds a real free port next to one that is really taken", async () => {
    const holder = net.createServer();
    await new Promise<void>((resolve) => holder.listen(0, "127.0.0.1", resolve));
    const taken = (holder.address() as net.AddressInfo).port;
    try {
      assert.equal(await isPortFree("127.0.0.1", taken), false);
      const found = await findFreePort("127.0.0.1", taken);
      assert.ok(found !== null && found > taken, `expected a port above ${taken}, got ${found}`);
    } finally {
      await new Promise((resolve) => holder.close(resolve));
    }
  });
});
