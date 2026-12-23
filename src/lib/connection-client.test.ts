/**
 * What the browser remembers about the connection to Google: that it asks
 * again when it should, and that an answer which has been overtaken is
 * dropped. The server is a stand-in; nothing here needs a page.
 */
import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, describe, it, mock } from "node:test";
import {
  currentConnection,
  loadConnection,
  refreshConnection,
  runConnectionCheck,
} from "./connection-client";
import { loadTenantList, notifyTenantsChanged, subscribeTenantId } from "./tenant-client";

type Answer = () => Response | Promise<Response>;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const status = (diagnosis: string, over: Record<string, unknown> = {}) => () =>
  json({
    source: "tenant", tenantId: "t1", permissionSet: "full", stale: false, ai: false, firstScanDone: true,
    health: { diagnosis, checkedAt: "2026-12-23T10:00:00.000Z" },
    ...over,
  });
const down: Answer = () => Promise.reject(new TypeError("fetch failed"));

let asked: string[] = [];
/** What the server says to the next requests for an address; the last one stays. */
let answers: Record<string, Answer[]> = {};
let realFetch: typeof fetch;

before(() => {
  realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const where = String(input).split("?")[0].replace("/api/admin/", "");
    asked.push(where);
    const list = answers[where] ?? [];
    const answer = list.length > 1 ? list.shift() : list[0];
    if (!answer) throw new Error(`nothing to answer ${where} with`);
    return answer();
  }) as typeof fetch;
});
after(() => {
  globalThis.fetch = realFetch;
});
beforeEach(() => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.parse("2026-12-23T12:00:00Z") });
  answers = {};
  asked = [];
  // As when the tenants changed: everything known is forgotten.
  notifyTenantsChanged();
});
afterEach(() => mock.timers.reset());
const settle = async () => {
  for (let i = 0; i < 10; i++) await new Promise<void>((resolve) => setImmediate(resolve));
};
const reads = () => asked.filter((a) => a === "connection-health").length;

describe("reading the status", () => {
  it("dates a check by its age, whatever this browser's clock says", async () => {
    answers["connection-health"] = [status("ok", { ageMs: 120_000 })];
    await loadConnection("t1");
    assert.equal(currentConnection().health?.checkedAt, "2026-12-23T11:58:00.000Z");
  });

  it("tries once more by itself after a failure, and again on the next page", async () => {
    answers["connection-health"] = [down, down, status("ok")];
    await loadConnection("t1");
    assert.equal(currentConnection().status, "error");
    mock.timers.tick(5_000);
    await settle();
    assert.equal(reads(), 2, "tried again a few seconds later");
    assert.equal(currentConnection().status, "error");
    mock.timers.tick(60_000);
    await settle();
    assert.equal(reads(), 2, "but not for ever");

    refreshConnection();
    await settle();
    assert.equal(currentConnection().status, "loaded");
    assert.equal(currentConnection().health?.diagnosis, "ok");
  });

  it("is asked for again by a page opened a minute later, and not by one sooner", async () => {
    answers["connection-health"] = [status("unreachable"), status("ok")];
    await loadConnection("t1");
    mock.timers.tick(59_000);
    refreshConnection();
    await settle();
    assert.equal(reads(), 1);
    mock.timers.tick(2_000);
    refreshConnection();
    assert.equal(currentConnection().status, "loaded", "nothing disappears while it asks");
    await settle();
    assert.equal(reads(), 2);
    assert.equal(currentConnection().health?.diagnosis, "ok");
  });

  it("keeps what it knows when such a re-read fails", async () => {
    answers["connection-health"] = [status("not-delegated"), down];
    await loadConnection("t1");
    mock.timers.tick(61_000);
    refreshConnection();
    await settle();
    assert.equal(reads(), 2);
    assert.equal(currentConnection().status, "loaded");
    assert.equal(currentConnection().health?.diagnosis, "not-delegated");
  });
});

describe("running a check", () => {
  const result = (diagnosis: string) => json({ success: true, data: { diagnosis } });

  it("drops the answer of a check that was started again", async () => {
    let finishFirst: (r: Response) => void = () => {};
    answers["preflight-scopes"] = [
      () => new Promise<Response>((resolve) => (finishFirst = resolve)),
      () => result("ok"),
    ];
    answers["connection-health"] = [status("ok")];
    await loadConnection("t1");

    const first = runConnectionCheck("t1");
    assert.equal(currentConnection().checking, true);
    const second = await runConnectionCheck("t1");
    assert.equal(second?.ok && second.result.diagnosis, "ok");
    assert.equal(currentConnection().checking, false);

    finishFirst(result("missing"));
    assert.equal(await first, null, "overtaken: nobody may show it");
    assert.equal(currentConnection().health?.diagnosis, "ok");
  });

  it("is still running for as long as the newest one is", async () => {
    let finishSecond: (r: Response) => void = () => {};
    answers["preflight-scopes"] = [
      () => result("missing"),
      () => new Promise<Response>((resolve) => (finishSecond = resolve)),
    ];
    answers["connection-health"] = [status("ok")];
    await loadConnection("t1");
    const first = runConnectionCheck("t1");
    const second = runConnectionCheck("t1");
    assert.equal(await first, null);
    assert.equal(currentConnection().checking, true);
    finishSecond(result("ok"));
    assert.equal((await second)?.ok, true);
    assert.equal(currentConnection().checking, false);
  });
});

describe("a tenant changed in another tab", () => {
  const tenant = {
    id: "t1", name: "Acme", color: "blue", adminEmail: "a@example.com", credentialsFile: "/k.json", hasGeminiApiKey: false,
  };
  const listing = (over: Record<string, unknown>) => () =>
    json({ tenants: [{ ...tenant, ...over }], activeTenantId: "t1" });

  it("is news to this one when its permissions changed, and only then", async () => {
    let told = 0;
    const stop = subscribeTenantId(() => told++);
    try {
      answers["/api/tenants"] = [
        listing({ permissionSet: "audit" }),
        listing({ permissionSet: "audit" }),
        listing({}),
        listing({ hasGeminiApiKey: true }),
      ];
      await loadTenantList();
      assert.equal(told, 1, "the first answer");
      await loadTenantList();
      assert.equal(told, 1, "the same again is no news");
      await loadTenantList();
      assert.equal(told, 2, "from audits only to everything");
      await loadTenantList();
      assert.equal(told, 3, "a Gemini key was added");
    } finally {
      stop();
    }
  });
});
