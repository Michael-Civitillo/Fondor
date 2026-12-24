/**
 * The per-call timeout on Google requests is a timer that is cleared when the
 * call ends. (The client library's own runs its full length after every call
 * and keeps the request that made it in memory until it fires.) The request
 * for the access token behind a call, which the library sends with no limit
 * at all, gets one too.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import { after, before, beforeEach, describe, it, mock } from "node:test";
import { exportMailboxPage, listExternallySharedFiles, listUsers, withGoogleRetry } from "./admin-sdk";
import { errorStatusFor } from "./api-errors";
import { GoogleTimeoutError, isAbortError, judgeFailure, TOKEN_ENDPOINT } from "./google-errors";
import type { Tenant } from "./tenant-types";
import { installFakeGoogle, json } from "./test-support/fake-google";

const fake = installFakeGoogle();
let tenant: Tenant;

/** The signal each request to Google was sent with, in order. */
let signals: AbortSignal[] = [];
/** How many of the next API requests get no answer until their signal aborts. */
let unanswered = 0;
/** Told when a request is given up on: a real answer breaks off then. */
let cutOff: ((why: unknown) => void) | null = null;
/** Only requests to a path containing this are noted and left unanswered. */
let watched = "";
/** The same for requests for an access token. */
let tokenSignals: Array<AbortSignal | null> = [];
let tokensUnanswered = 0;

before(() => {
  tenant = fake.tenant();
  // Around the stand-in's fetch: note each request's signal, and leave some
  // requests hanging the way a stalled connection does.
  const w = (globalThis as unknown as { window: { fetch: typeof fetch } }).window;
  const answer = w.fetch;
  w.fetch = ((input: RequestInfo | URL, init: RequestInit = {}) => {
    const forToken = String(input).includes("/token");
    const ours = !forToken && String(input).includes(watched);
    if (ours && init.signal) signals.push(init.signal);
    if (forToken) tokenSignals.push(init.signal ?? null);
    init.signal?.addEventListener("abort", () => cutOff?.(init.signal?.reason));
    const leave = forToken ? tokensUnanswered-- > 0 : ours && unanswered-- > 0;
    if (leave) {
      return new Promise<Response>((_, reject) => {
        init.signal?.addEventListener("abort", () =>
          reject(Object.assign(new Error("The operation was aborted."), { name: "AbortError" }))
        );
      });
    }
    return answer(input, init);
  }) as typeof fetch;
});

beforeEach(() => {
  signals = [];
  unanswered = 0;
  tokenSignals = [];
  tokensUnanswered = 0;
  watched = "/users";
  fake.google.reset((call) => {
    if (call.url.pathname.endsWith("/users")) {
      return json({ users: [{ primaryEmail: "alice@example.com", name: { fullName: "Alice" } }] });
    }
    if (call.url.pathname.endsWith("/customer/my_customer/domains")) {
      return json({ domains: [{ domainName: "example.com", isPrimary: true, verified: true }] });
    }
    if (call.url.pathname === "/drive/v3/files") return json({ files: [] });
    return undefined;
  });
});

/** Let promise callbacks and I/O callbacks that are already due run. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

describe("the timeout on a call to Google", () => {
  it("is cancelled once the call has been answered", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const result = await listUsers(tenant);
      assert.equal(result.users.length, 1);
      assert.equal(signals.length, 1);
      // Long past any timeout: a timer left running would abort the signal now.
      mock.timers.tick(10 * 60_000);
      await settle();
      assert.equal(signals[0].aborted, false);
    } finally {
      mock.timers.reset();
    }
  });

  it("still ends a call that gets no answer", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      unanswered = 1;
      // Settled either way; looked at below.
      const call = listUsers(tenant).then(
        () => "answered",
        (e: Error) => e.message
      );
      for (let i = 0; i < 50 && signals.length === 0; i++) await settle();
      assert.equal(signals.length, 1);

      mock.timers.tick(29_999);
      await settle();
      assert.equal(signals[0].aborted, false, "not before the timeout");
      mock.timers.tick(1);
      await settle();
      assert.equal(signals[0].aborted, true, "at the timeout");
      assert.equal((signals[0].reason as Error).name, "TimeoutError");
      // Said as what it is. The client's own word for it is "aborted", as if
      // somebody had cancelled the call.
      for (let i = 0; i < 5; i++) {
        mock.timers.tick(10_000);
        await settle();
      }
      assert.equal(await call, "answered", "and a read is tried again");
      assert.equal(signals.length, 2);
    } finally {
      mock.timers.reset();
    }
  });

  it("gives way to the caller's own cancellation, and lets go of the caller's signal", async () => {
    // The Drive request, which is the one sent with the caller's signal.
    watched = "/drive/v3/files";
    unanswered = 1;
    const caller = new AbortController();
    const removed: string[] = [];
    const remove = caller.signal.removeEventListener.bind(caller.signal);
    caller.signal.removeEventListener = ((type: string, ...rest: unknown[]) => {
      removed.push(type);
      return (remove as (...args: unknown[]) => void)(type, ...rest);
    }) as typeof caller.signal.removeEventListener;

    const scan = listExternallySharedFiles(tenant, "alice@example.com", undefined, {
      signal: caller.signal,
    });
    for (let i = 0; i < 50 && signals.length === 0; i++) await settle();
    assert.equal(signals.length, 1);
    assert.notEqual(signals[0], caller.signal, "the request has its own signal");
    caller.abort();
    await assert.rejects(scan);
    await settle();
    assert.equal(signals[0].aborted, true);
    assert.ok(removed.includes("abort"), "the listener on the caller's signal was removed");
  });
});

describe("a call that got no answer in time", () => {
  it("says so, is not taken for a cancellation, and gives up after two tries", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      unanswered = 100;
      let failure: unknown = null;
      const call = listUsers(tenant).catch((e) => (failure = e));
      for (let i = 0; i < 40 && failure === null; i++) {
        await settle();
        mock.timers.tick(5_000);
      }
      await call;
      assert.ok(failure instanceof GoogleTimeoutError, String(failure));
      assert.match(failure.message, /did not answer within 30 seconds/);
      assert.equal(isAbortError(failure), false);
      assert.equal(errorStatusFor(failure), 504);
      assert.equal(signals.length, 2);
      // And says how many of its tries were silences: both.
      assert.equal(failure.times, 2);
    } finally {
      mock.timers.reset();
    }
  });

  it("counts its silences for itself, with one error in the hands of two calls", async () => {
    // Calls that wait for the same access token are all handed the one error
    // when it does not come. The second silence of one of them is the first
    // of another: neither reads the other's count.
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const reads = { retryServerErrors: true };
      const why = new Error("The operation was aborted.");
      const shared = [new GoogleTimeoutError(15_000), new GoogleTimeoutError(15_000, why)];
      const lost = () => Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
      const ended: unknown[] = [];
      let a = 0;
      let b = 0;
      // Silent twice: given up at the second, which is the error they share.
      void withGoogleRetry(async () => Promise.reject(shared[a++]), reads).catch((e: unknown) => (ended[0] = e));
      // Lost twice, and then that same error, which is its first silence.
      void withGoogleRetry(async () => Promise.reject(b++ < 2 ? lost() : shared[1]), reads).catch(
        (e: unknown) => (ended[1] = e)
      );
      // And one whose every try is itself tried twice: what was called has
      // counted its own, and that is added up.
      let c = 0;
      const twice = () => withGoogleRetry(async () => Promise.reject((c++, new GoogleTimeoutError(15_000))), reads);
      void withGoogleRetry(twice, reads).catch((e: unknown) => (ended[2] = e));
      for (let i = 0; i < 60 && !(0 in ended && 1 in ended && 2 in ended); i++) {
        await settle();
        mock.timers.tick(10_000);
      }
      const [one, other, nested] = ended as GoogleTimeoutError[];
      assert.deepEqual([a, b, one.times, other.times, shared.map((e) => e.times)], [2, 3, 2, 1, [1, 1]]);
      assert.deepEqual(
        [one.message, one.code, one instanceof GoogleTimeoutError, one === shared[1], one.cause],
        [shared[1].message, "ETIMEDOUT", true, false, why]
      );
      assert.equal(other, shared[1]);
      assert.deepEqual([c, nested.times], [4, 4]);

      // What is thrown says everything the error it was made from did: where
      // it failed, and that a try before it may have been carried out. A
      // silence of the call, and then one of the request for a token, which
      // by itself would say that nothing was done.
      const at = (url: string) => Object.assign(new Error("The operation was aborted."), { config: { url } });
      const atCall = new GoogleTimeoutError(30_000, at("https://admin.googleapis.com/admin/directory/v1/users"));
      const atToken = Object.assign(new GoogleTimeoutError(15_000, at(TOKEN_ENDPOINT)), { times: 0 });
      let n = 0;
      void withGoogleRetry(async () => Promise.reject(n++ === 0 ? atCall : atToken), reads).catch((e: unknown) => (ended[3] = e));
      for (let i = 0; i < 20 && !(3 in ended); i++) {
        await settle();
        mock.timers.tick(10_000);
      }
      const last = ended[3] as GoogleTimeoutError;
      assert.deepEqual(
        [last.times, last === atToken, last.cause === atToken.cause, judgeFailure(atToken).applied, judgeFailure(last).applied],
        [1, false, true, "no", "unknown"]
      );
    } finally {
      mock.timers.reset();
    }
  });
});

describe("the timeout on the request for an access token", () => {
  /** A tenant whose key has been used for nothing yet, so a token has to be asked for. */
  let made = 0;
  const unused = (): Tenant => {
    const file = `${tenant.credentialsFile}.${++made}.json`;
    fs.copyFileSync(tenant.credentialsFile, file);
    return { ...tenant, credentialsFile: file };
  };

  it("ends a stalled one after fifteen seconds, and later calls get a token of their own", async () => {
    const fresh = unused();
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      tokensUnanswered = 1;
      const first = listUsers(fresh).then(
        () => "answered",
        (e: Error) => e.message
      );
      for (let i = 0; i < 50 && tokenSignals.length === 0; i++) await settle();
      assert.equal(tokenSignals.length, 1);
      // Made while the first is waiting. The library hands both the same
      // request, so the stall used to be everyone's, with no end to it.
      const second = listUsers(fresh).then(
        () => "answered",
        (e: Error) => e.message
      );
      await settle();
      assert.equal(tokenSignals.length, 1, "shared, not asked for twice");

      mock.timers.tick(14_999);
      await settle();
      assert.equal(tokenSignals[0]?.aborted, false, "not before the limit");
      mock.timers.tick(1);
      await settle();
      assert.equal(tokenSignals[0]?.aborted, true, "at the limit");
      // Both simply ask again, together: the stall is not handed on.
      for (let i = 0; i < 5; i++) {
        mock.timers.tick(10_000);
        await settle();
      }
      assert.deepEqual([await first, await second], ["answered", "answered"]);
      assert.equal((await listUsers(fresh)).users.length, 1);
      assert.equal(tokenSignals.length, 2);
    } finally {
      mock.timers.reset();
    }
  });

  it("is no silence of the message that the call was for", async () => {
    // Two silences of a call name its message as one Gmail won't serve. Those
    // of the request for a token were counted as such, though the call was
    // never made: a token asked for twice in vain and given at the third
    // asking left the message out of the export, with Gmail never asked.
    const fresh = unused();
    const asked: string[] = [];
    fake.google.reset((call) => {
      const path = call.url.pathname;
      if (path.endsWith("/labels")) return json({ labels: [] });
      const id = /\/messages\/([ac])$/.exec(path)?.[1];
      if (!id) return undefined;
      asked.push(`${id} ${call.url.searchParams.get("format")}`);
      return json({ id, threadId: id, internalDate: "1700000000000", labelIds: ["INBOX"], raw: "RnJvbTogYUBiLmMNCg0KaGk" });
    });
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      tokensUnanswered = 2;
      let page: Awaited<ReturnType<typeof exportMailboxPage>> | null = null;
      const exported = exportMailboxPage(fresh, "alice@example.com", { pendingIds: ["c"], served: "a" }).then((p) => (page = p));
      for (let i = 0; i < 80 && page === null; i++) {
        await settle();
        mock.timers.tick(5_000);
      }
      await exported;
      assert.deepEqual(
        [page!.messages.map((m) => m.id), page!.skipped, tokenSignals.length, asked.filter((a) => a.startsWith("c")).length],
        [["c"], [], 3, 1]
      );
    } finally {
      mock.timers.reset();
    }
  });

  it("is cancelled once the token has arrived", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      await listUsers(unused());
      assert.equal(tokenSignals.length, 1);
      mock.timers.tick(10 * 60_000);
      await settle();
      assert.equal(tokenSignals[0]?.aborted, false);
    } finally {
      mock.timers.reset();
    }
  });
});

describe("a message that takes long to arrive", () => {
  const RAW = "UmF3".repeat(200);
  /** Answers with a message in pieces, one whenever `next` is called. */
  const inPieces = () => {
    const text = new TextEncoder().encode(JSON.stringify({ id: "big", raw: RAW, snippet: "é" }));
    let send!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({ start: (c) => void (send = c) });
    cutOff = (why) => send.error(why);
    let at = 0;
    const next = (bytes: number) => {
      send.enqueue(text.slice(at, (at += bytes)));
      if (at >= text.length) send.close();
      return at >= text.length;
    };
    return { res: new Response(body, { headers: { "content-type": "application/json" } }), next };
  };
  const mailbox = (big: () => Response | Promise<Response>) =>
    fake.google.reset((call) => {
      const path = call.url.pathname;
      if (path.endsWith("/messages")) return json({ messages: [{ id: "big" }] });
      if (path.endsWith("/labels")) return json({ labels: [] });
      if (!path.endsWith("/messages/big")) return undefined;
      // Asked about without what is in it, Gmail knows the message.
      return call.url.searchParams.get("format") === "minimal" ? json({ id: "big" }) : big();
    });
  after(() => (cutOff = null));
  const settleAll = async () => {
    for (let i = 0; i < 10; i++) await settle();
  };

  it("is waited for as long as something comes in", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const message = inPieces();
      mailbox(() => message.res);
      const page = exportMailboxPage(tenant, "alice@example.com");
      await settleAll();
      // A piece every 40 seconds, for well over a minute in all.
      for (let whole = false; !whole; ) {
        mock.timers.tick(40_000);
        whole = message.next(200);
        await settleAll();
      }
      const { messages, skipped } = await page;
      assert.deepEqual([messages[0].raw, skipped], [RAW, []]);
    } finally {
      mock.timers.reset();
    }
  });

  it("is given up on when nothing comes any more", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      let asked = 0;
      mailbox(() => {
        asked++;
        const { res, next } = inPieces();
        next(50);
        return res;
      });
      const page = exportMailboxPage(tenant, "alice@example.com").then((p) => p.skipped, (e) => e);
      for (let i = 0; i < 40; i++) {
        mock.timers.tick(5_000);
        await settleAll();
      }
      const outcome = await page;
      // Twice, and Gmail answered about the mailbox in between: it is this message.
      assert.equal(asked, 2);
      assert.deepEqual(outcome, [{ id: "big", error: "Google did not answer within 45 seconds." }]);
    } finally {
      mock.timers.reset();
    }
  });

  it("reads what a late refusal says from the answer itself", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const answers: Array<() => void> = [];
      const refusal = () => json({ error: { code: 404, message: "Requested entity was not found.", errors: [{ reason: "notFound" }] } }, 404);
      mailbox(
        () =>
          new Promise<Response>((resolve, reject) => {
            answers.push(() => resolve(refusal()));
            cutOff = reject;
          })
      );
      const page = exportMailboxPage(tenant, "alice@example.com");
      for (let i = 0; i < 50 && answers.length < 1; i++) await settle();
      // Refused after 40 seconds. It used to be asked for a second time, to
      // read what the refusal said: one more request for every refusal.
      mock.timers.tick(40_000);
      answers[0]();
      const { skipped } = await page;
      assert.deepEqual([skipped, answers.length], [[{ id: "big", error: "Requested entity was not found." }], 1]);
    } finally {
      mock.timers.reset();
    }
  });

  it("is waited for as it comes in, also when Google served it only at the second try", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      // Told to slow down at first. The request that followed a refusal was
      // not read as it came in: this message, which takes over a minute to
      // arrive, was given up on after 45 seconds and left out of the backup.
      let asked = 0;
      const message = inPieces();
      mailbox(() =>
        ++asked === 1
          ? json({ error: { code: 429, message: "Rate Limit Exceeded", errors: [{ reason: "rateLimitExceeded" }] } }, 429)
          : message.res
      );
      const page = exportMailboxPage(tenant, "alice@example.com");
      await settleAll();
      // The pause before the second try.
      mock.timers.tick(1_000);
      await settleAll();
      assert.equal(asked, 2);
      for (let whole = false; !whole; ) {
        mock.timers.tick(40_000);
        whole = message.next(200);
        await settleAll();
      }
      const { messages, skipped } = await page;
      assert.deepEqual([messages[0].raw, skipped, asked], [RAW, [], 2]);
    } finally {
      mock.timers.reset();
    }
  });

  it("passes on Google's own words when it refuses", async () => {
    mailbox(() => json({ error: { code: 404, message: "Requested entity was not found.", errors: [{ reason: "notFound" }] } }, 404));
    const { skipped } = await exportMailboxPage(tenant, "alice@example.com");
    assert.deepEqual(skipped, [{ id: "big", error: "Requested entity was not found." }]);
  });
});
