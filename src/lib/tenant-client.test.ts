/**
 * The tenant a tab is on, and the one its address names: when that is taken
 * out, and how. And a switch chosen by hand: one at a time for the whole tab,
 * and what the tab does when no answer comes.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, it, mock } from "node:test";
import {
  forTenant,
  pathKeepingTenant,
  setCurrentTenantState,
  subscribeSwitchFailure,
  subscribeSwitching,
  subscribeTenantId,
  switchFailure,
  switchingTo,
  switchTenant,
  switchTenantInTurn,
  syncCurrentTenant,
  tenantStateGeneration,
} from "./tenant-client";
import type { Tenant } from "./tenant-types";

/** A tab's address bar and history, as far as the module uses them. */
function tab(href: string) {
  const location = new URL(href);
  /** What the router keeps with the entry: it carries the router's mark. */
  const own = { __NA: true };
  /** The state each change of address was made with. */
  const changes: unknown[] = [];
  (globalThis as unknown as { window: unknown }).window = {
    location,
    history: {
      state: own,
      replaceState: (state: unknown, _title: string, url: URL | string) => {
        changes.push(state);
        location.href = String(url);
      },
    },
  };
  return { at: () => location.pathname + location.search, own, changes };
}

/** Until what is under way has got as far as it gets by itself. */
const soon = async () => {
  for (let i = 0; i < 50; i++) await null;
};

/** An answer, no answer at all, or an answer made for the request's own signal. */
type Answer = Response | Error | ((signal: AbortSignal | null) => Response);

/**
 * An answer whose headers come and whose body never ends, until the request
 * is given up: as a browser's fetch has it, the body then fails.
 */
const neverEnding = (status: number) => (signal: AbortSignal | null) =>
  new Response(
    new ReadableStream({
      start(body) {
        body.enqueue(new TextEncoder().encode('{"error":"'));
        signal?.addEventListener("abort", () => body.error(new DOMException("Aborted", "AbortError")));
      },
    }),
    { status }
  );

/** The server: every request waits to be answered, the one asked first is answered first. */
function server() {
  const asked: string[] = [];
  const signals: Array<AbortSignal | null> = [];
  const waiting: Array<(res: Answer) => void> = [];
  globalThis.fetch = ((url: string, init?: RequestInit) => {
    asked.push(`${init?.method ?? "GET"} ${url}`);
    signals.push(init?.signal ?? null);
    return new Promise<Response>((resolve, reject) => {
      const answer = (res: Answer) => {
        if (res instanceof Error) return reject(res);
        resolve(typeof res === "function" ? res(init?.signal ?? null) : res);
      };
      waiting.push(answer);
      init?.signal?.addEventListener("abort", () => {
        waiting.splice(waiting.indexOf(answer), 1);
        reject(new DOMException("Aborted", "AbortError"));
      });
    });
  }) as typeof fetch;
  return {
    asked,
    signals,
    answers: async (res: Answer) => {
      await soon();
      const answer = waiting.shift();
      assert.ok(answer, `nothing is waiting for an answer (asked so far: ${asked.join(", ") || "nothing"})`);
      answer(res);
      await soon();
    },
  };
}
/** The server's list of tenants, saying which one it has active. */
const activeIs = (id: string | null) => new Response(JSON.stringify({ tenants: [], activeTenantId: id }));
const refusal = (error: string, status: number) => new Response(JSON.stringify({ error }), { status });
const errorPage = () => new Response("<html>Bad gateway</html>", { status: 502 });
/** What a gateway in between says for itself, in JSON. */
const gatewayError = () => new Response(JSON.stringify({ message: "Endpoint request timed out" }), { status: 504 });
/** And one that says it in the very shape the app refuses with. */
const gatewayRefusal = () => refusal("Gateway Timeout", 504);
/** An error answer to a switch, and the server saying afterwards which tenant it has. */
const refuses = async (s: ReturnType<typeof server>, answer: Response, on: string | null) => {
  await s.answers(answer);
  await s.answers(activeIs(on));
};

const tenant = (id: string): Tenant => ({
  id,
  name: `Tenant ${id}`,
  color: "blue",
  credentialsFile: `/keys/${id}.json`,
  adminEmail: `admin@${id.toLowerCase()}.example`,
});

/** Every tenant the tab is moved to from here on, in order. */
const watching: Array<() => void> = [];
function moves(): Array<string | null> {
  const seen: Array<string | null> = [];
  watching.push(subscribeTenantId((id) => seen.push(id)));
  return seen;
}

const realFetch = globalThis.fetch;
afterEach(() => {
  for (const stop of watching.splice(0)) stop();
  delete (globalThis as unknown as { window?: unknown }).window;
  globalThis.fetch = realFetch;
  mock.timers.reset();
});

// First in this file: nothing has said yet which tenant the tab is on.
describe("a new tab", () => {
  it("takes the tenant its address names, and after that stays where it is", () => {
    const [A, B, C] = [tenant("A"), tenant("B"), tenant("C")];
    const t = tab("http://localhost/offboarding?user=a%40b.c&tenant=B");
    assert.equal(tenantStateGeneration(), 0);
    const to = moves();
    // Not the one the server has active: the link was about B.
    syncCurrentTenant([A, B], "A", 0);
    assert.deepEqual([to, t.at(), t.changes], [["B"], "/offboarding?user=a%40b.c&tenant=B", []]);
    // The next list changes nothing, whichever one the server has by then.
    const known = tenantStateGeneration();
    syncCurrentTenant([A, B, C], "C", known);
    assert.deepEqual([to, tenantStateGeneration()], [["B"], known]);
    // Its tenant is gone: the server's, and not what an address names by then.
    tab("http://localhost/offboarding?tenant=A");
    syncCurrentTenant([A, C], "C", known);
    assert.deepEqual(to, ["B", "C"]);
  });
});

describe("the tenant in the address", () => {
  it("is added to a link for a new tab", () => {
    assert.equal(forTenant("/offboarding", "A"), "/offboarding?tenant=A");
    assert.equal(forTenant("/offboarding?user=a%40b.c", "A 1"), "/offboarding?user=a%40b.c&tenant=A%201");
    assert.equal(forTenant("/offboarding", null), "/offboarding");
  });

  it("is taken out when the tab has moved to another tenant, in a way the router does not hear of", () => {
    const t = tab("http://localhost/offboarding?user=a%40b.c&tenant=A");
    setCurrentTenantState("B", null);
    assert.equal(t.at(), "/offboarding?user=a%40b.c");
    // With the entry's own state. A change made with null is a move to the
    // router, and one that is under way (a link just clicked) is dropped for it.
    assert.equal(t.changes.length, 1);
    assert.equal(t.changes[0], t.own);
  });

  it("stays while a switch is under way: a reload is for the tenant the tab is still on", async () => {
    const t = tab("http://localhost/offboarding?user=a%40b.c&tenant=A");
    setCurrentTenantState("A", null);
    const to = moves();
    const s = server();
    const going = switchTenant("B", tenant("B"));
    assert.deepEqual(s.asked, ["POST /api/tenants/B/activate"]);
    // Nothing has moved yet: not the tab, and not its address.
    assert.deepEqual([to, t.at(), t.changes], [[], "/offboarding?user=a%40b.c&tenant=A", []]);
    await s.answers(new Response("{}"));
    assert.deepEqual(await going, { ok: true });
    assert.deepEqual([to, t.at(), t.changes], [["B"], "/offboarding?user=a%40b.c", [t.own]]);
    // Moved with what is known of the tenant: a list that says the same of it
    // is no news to anything that watches.
    const known = tenantStateGeneration();
    syncCurrentTenant([tenant("A"), tenant("B")], "A", known);
    assert.deepEqual([to, tenantStateGeneration()], [["B"], known]);
  });

  it("is not touched by a switch that is refused, or never answered", async () => {
    // Nothing was taken out, so there is nothing to put back, and no change
    // of address that could drop a link clicked in the meantime.
    const t = tab("http://localhost/tenants?tenant=A");
    setCurrentTenantState("A", null);
    const to = moves();
    const s = server();
    const refused = switchTenant("B", null);
    await refuses(s, refusal("Tenant not found", 404), "A");
    assert.deepEqual(await refused, { ok: false, answered: true, error: "Tenant not found" });
    // Asked after a refusal as well: only the server says that it did not switch.
    assert.deepEqual(s.asked, ["POST /api/tenants/B/activate", "GET /api/tenants"]);
    // No answer, and the server is on another tenant, or cannot be asked either.
    // (An answer that is not the list is not taken for one, whatever is in it.)
    const notTheList = new Response(JSON.stringify({ tenants: [], activeTenantId: "B" }), { status: 500 });
    for (const then of [activeIs("A"), activeIs(null), new TypeError("fetch failed"), refusal("Unauthorized", 401), notTheList]) {
      const lost = switchTenant("B", null);
      await s.answers(new TypeError("fetch failed"));
      await s.answers(then);
      assert.deepEqual(await lost, { ok: false, answered: false, error: null });
    }
    // The error of something in between, as a page or as JSON, with the server
    // on another tenant. What it said for itself is kept when it said it as
    // the app does.
    for (const [answer, said] of [[errorPage, null], [gatewayError, null], [gatewayRefusal, "Gateway Timeout"]] as const) {
      const odd = switchTenant("B", null);
      await refuses(s, answer(), "A");
      assert.deepEqual(await odd, { ok: false, answered: true, error: said });
    }
    assert.deepEqual([to, t.at(), t.changes], [[], "/tenants?tenant=A", []]);
  });

  it("is left alone when it names none, or the one the tab is on", () => {
    const none = tab("http://localhost/groups?q=x");
    setCurrentTenantState("B", null);
    assert.deepEqual([none.at(), none.changes], ["/groups?q=x", []]);
    const same = tab("http://localhost/audit?tenant=A");
    setCurrentTenantState("A", null);
    assert.deepEqual([same.at(), same.changes], ["/audit?tenant=A", []]);
  });

  it("is taken out when the tab moves to another tenant by itself", () => {
    // Not chosen by hand: the tenant was deleted, say, and the tab took the next.
    const t = tab("http://localhost/audit?tenant=A");
    setCurrentTenantState("B", null);
    assert.deepEqual([t.at(), t.changes], ["/audit", [t.own]]);
    // Or names one that there is not.
    const unknown = tab("http://localhost/audit?tenant=nope&q=1");
    setCurrentTenantState(null, null);
    assert.deepEqual([unknown.at(), unknown.changes], ["/audit?q=1", [unknown.own]]);
  });

  it("does not keep the tab from moving when the browser refuses the change", () => {
    tab("http://localhost/audit?tenant=A");
    (globalThis as unknown as { window: { history: { replaceState: () => void } } }).window.history.replaceState = () => {
      throw new DOMException("Too many calls", "SecurityError");
    };
    setCurrentTenantState("A", null);
    const to = moves();
    setCurrentTenantState("B", null);
    assert.deepEqual(to, ["B"]);
  });
});

describe("the page that a tab loads to go on, after signing in again", () => {
  it("names the tab's tenant when the server is on another one, or does not say", async () => {
    // Loaded as it is, the page takes the server's tenant: a colleague had
    // switched, and the tab that signed in again was on their tenant without
    // a word.
    tab("http://localhost/login?next=%2Fgroups");
    setCurrentTenantState("A", null);
    const s = server();
    const kept = async (path: string, answer: Answer) => {
      const to = pathKeepingTenant(path);
      await s.answers(answer);
      return to;
    };
    assert.equal(await kept("/groups", activeIs("B")), "/groups?tenant=A");
    assert.equal(await kept("/groups", activeIs(null)), "/groups?tenant=A");
    // No answer, or a refusal, is not "the same one".
    assert.equal(await kept("/groups", new TypeError("fetch failed")), "/groups?tenant=A");
    assert.equal(await kept("/groups", refusal("Unauthorized", 401)), "/groups?tenant=A");
    // Among what the path asks for already, and before what it points at.
    assert.equal(await kept("/offboarding?user=u1%40example.com#drive", activeIs("B")), "/offboarding?user=u1%40example.com&tenant=A#drive");
    assert.equal(await kept("/", activeIs("B")), "/?tenant=A");
    assert.equal(s.asked.every((asked) => asked === "GET /api/tenants"), true);
  });

  it("is left as it is when the server is on the tab's tenant, when the path names one, and for a tab with none", async () => {
    tab("http://localhost/login?next=%2Fgroups");
    setCurrentTenantState("A", null);
    const s = server();
    // The address has nothing to add: a reload goes on following the server.
    const same = pathKeepingTenant("/groups?q=x#top");
    await s.answers(activeIs("A"));
    assert.equal(await same, "/groups?q=x#top");
    // A link that names a tenant lands on that one: the server is not asked.
    assert.equal(await pathKeepingTenant("/offboarding?tenant=B&user=u1"), "/offboarding?tenant=B&user=u1");
    // A sign-in page that was opened by itself has no tenant to keep.
    setCurrentTenantState(null, null);
    assert.equal(await pathKeepingTenant("/groups"), "/groups");
    assert.deepEqual(s.asked, ["GET /api/tenants"]);
  });

  it("does not wait for a server that does not answer", async () => {
    tab("http://localhost/login");
    setCurrentTenantState("A", null);
    mock.timers.enable({ apis: ["setTimeout"] });
    const s = server();
    let to: string | null = null;
    void pathKeepingTenant("/groups").then((path) => (to = path));
    mock.timers.tick(4_999);
    await soon();
    assert.deepEqual([to, s.signals[0]?.aborted], [null, false]);
    mock.timers.tick(1);
    await soon();
    assert.deepEqual([to, s.signals[0]?.aborted], ["/groups?tenant=A", true]);
  });
});

describe("a switch chosen by hand", () => {
  it("is one at a time for the whole tab, whichever control asks", async () => {
    tab("http://localhost/tenants");
    setCurrentTenantState("A", null);
    const to = moves();
    const s = server();
    const first = switchTenant("B", null);
    // From the other control, while the first is on its way: not asked for.
    assert.equal(await switchTenant("C", null), null);
    assert.deepEqual(s.asked, ["POST /api/tenants/B/activate"]);
    await s.answers(new Response("{}"));
    assert.deepEqual(await first, { ok: true });
    // And again afterwards, also after one that failed.
    const second = switchTenant("C", null);
    await refuses(s, refusal("The settings could not be written", 500), "B");
    assert.deepEqual(await second, { ok: false, answered: true, error: "The settings could not be written" });
    const third = switchTenant("C", null);
    await s.answers(new Response("{}"));
    assert.deepEqual(await third, { ok: true });
    assert.deepEqual(s.asked.slice(1), ["POST /api/tenants/C/activate", "GET /api/tenants", "POST /api/tenants/C/activate"]);
    assert.deepEqual(to, ["B", "C"]);
  });

  it("moves the tab when the server has switched and its answer never came", async () => {
    // The request arrived, the answer did not: lost on the way, or later than
    // the tab waits. The tab said that the switch had failed, stayed where it
    // was, and was on the other tenant after its next reload.
    // Or an error came in its place, from something in between that had
    // stopped waiting: a page, or JSON, also in the words the app refuses with.
    for (const answer of [() => new TypeError("fetch failed"), errorPage, gatewayError, gatewayRefusal]) {
      const t = tab("http://localhost/offboarding?tenant=A");
      setCurrentTenantState("A", null);
      const to = moves();
      const s = server();
      const going = switchTenant("B", null);
      await s.answers(answer());
      assert.deepEqual(s.asked, ["POST /api/tenants/B/activate", "GET /api/tenants"]);
      // Still under way while the server is asked which tenant it has.
      assert.deepEqual([to, await switchTenant("C", null)], [[], null]);
      await s.answers(activeIs("B"));
      assert.deepEqual(await going, { ok: true });
      assert.deepEqual([to, t.at(), switchFailure()], [["B"], "/offboarding", null]);
    }
  });

  it("ends when the server never answers, so that both controls come back", async () => {
    tab("http://localhost/tenants");
    setCurrentTenantState("A", null);
    mock.timers.enable({ apis: ["setTimeout"] });
    const to = moves();
    const s = server();
    const hung = switchTenant("B", null);
    // Twenty seconds for the switch, and not a moment less.
    mock.timers.tick(19_999);
    await soon();
    assert.deepEqual([s.signals[0]?.aborted, s.asked.length], [false, 1]);
    assert.equal(await switchTenant("C", null), null);
    mock.timers.tick(1);
    await soon();
    assert.equal(s.signals[0]?.aborted, true);
    // Then five for asking which tenant the server has, with the controls still off.
    assert.deepEqual(s.asked, ["POST /api/tenants/B/activate", "GET /api/tenants"]);
    mock.timers.tick(4_999);
    await soon();
    assert.deepEqual([s.signals[1]?.aborted, await switchTenant("C", null)], [false, null]);
    mock.timers.tick(1);
    assert.deepEqual(await hung, { ok: false, answered: false, error: null });
    assert.deepEqual([s.signals[1]?.aborted, to], [true, []]);
    const next = switchTenant("C", null);
    await s.answers(new Response("{}"));
    assert.deepEqual([await next, to], [{ ok: true }, ["C"]]);
  });

  it("ends when an answer begins and never ends, whichever of the two answers it is", async () => {
    // The limits are on the whole of an answer, and not on its first line:
    // with the timer stopped once the headers were there, an error whose
    // body never came kept both controls off for good.
    tab("http://localhost/tenants");
    setCurrentTenantState("A", null);
    mock.timers.enable({ apis: ["setTimeout"] });
    const to = moves();
    const s = server();
    // The error of something in between, and its body stops coming.
    const hung = switchTenant("B", null);
    await s.answers(neverEnding(502));
    mock.timers.tick(19_999);
    await soon();
    assert.deepEqual([s.asked, s.signals[0]?.aborted], [["POST /api/tenants/B/activate"], false]);
    mock.timers.tick(1);
    await soon();
    // Given up, and then the server is asked as after any error: it had switched.
    assert.deepEqual([s.asked[1], s.signals[0]?.aborted], ["GET /api/tenants", true]);
    await s.answers(activeIs("B"));
    assert.deepEqual([await hung, to], [{ ok: true }, ["B"]]);
    // The list that says where the server is, and its body stops coming.
    const asking = switchTenant("C", null);
    await s.answers(new TypeError("fetch failed"));
    await s.answers(neverEnding(200));
    mock.timers.tick(4_999);
    await soon();
    assert.deepEqual([s.signals[3]?.aborted, await switchTenant("A", null)], [false, null]);
    mock.timers.tick(1);
    await soon();
    assert.equal(s.signals[3]?.aborted, true);
    assert.deepEqual([await asking, to], [{ ok: false, answered: false, error: null }, ["B"]]);
  });

  it("tells the controls when it begins and when it has ended, and the sidebar of one that failed", async () => {
    // Both controls are off while one is under way, and are told when to
    // come back: not told, they stayed off until the page was loaded again.
    tab("http://localhost/tenants");
    setCurrentTenantState("A", null);
    const s = server();
    const controls: Array<string | null> = [];
    const lines: Array<[string | null, string | null]> = [];
    watching.push(subscribeSwitching(() => controls.push(switchingTo())));
    // With each line, whether a switch was still under way when it came.
    watching.push(subscribeSwitchFailure(() => lines.push([switchingTo(), switchFailure()?.error ?? null])));
    const refused = switchTenant("B", null);
    assert.deepEqual(controls, ["B"]);
    await refuses(s, refusal("Tenant not found", 404), "A");
    await refused;
    assert.deepEqual(controls, ["B", null]);
    // The line comes when the controls are back, and not before.
    assert.deepEqual(lines, [[null, "Tenant not found"]]);
    // It goes as the next switch begins, and that one ends like any other.
    const next = switchTenant("B", null);
    assert.deepEqual([controls, lines.length, switchFailure()], [["B", null, "B"], 2, null]);
    await s.answers(new Response("{}"));
    await next;
    assert.deepEqual(controls, ["B", null, "B", null]);
    // One made in its turn is told of in the same way.
    const inTurn = switchTenantInTurn("C", null);
    await s.answers(new TypeError("fetch failed"));
    await s.answers(activeIs("B"));
    assert.deepEqual(await inTurn, { ok: false, answered: false, error: null });
    assert.deepEqual(controls, ["B", null, "B", null, "C", null]);
    assert.deepEqual(lines.length, 3);
  });

  it("is kept for the sidebar when it did not go through, until the next one begins or the tab has moved", async () => {
    // Whichever control asked: the one in the list of tenants is gone once a
    // link has been followed, and its failure was then said nowhere.
    tab("http://localhost/tenants");
    setCurrentTenantState("A", null);
    const s = server();
    const refused = switchTenant("B", null);
    assert.equal(switchFailure(), null);
    await s.answers(refusal("Tenant not found", 404));
    // Not yet: the server is being asked where it is.
    assert.equal(switchFailure(), null);
    await s.answers(activeIs("A"));
    assert.deepEqual(switchFailure(), { ok: false, answered: true, error: "Tenant not found" });
    assert.equal(await refused, switchFailure());
    // Gone as the next one begins, and there again when that fails too.
    const lost = switchTenant("B", null);
    assert.equal(switchFailure(), null);
    await s.answers(new TypeError("fetch failed"));
    assert.equal(switchFailure(), null);
    await s.answers(new TypeError("fetch failed"));
    assert.deepEqual([await lost, switchFailure()], Array(2).fill({ ok: false, answered: false, error: null }));
    // News about the tenant the tab is on leaves it; the tab on another one ends it.
    setCurrentTenantState("A", tenant("A"));
    assert.notEqual(switchFailure(), null);
    setCurrentTenantState("C", null);
    assert.equal(switchFailure(), null);
    // And one that goes through leaves nothing.
    const fine = switchTenant("B", null);
    await s.answers(new Response("{}"));
    assert.deepEqual([await fine, switchFailure()], [{ ok: true }, null]);
  });

  it("is made in its turn by a caller that cannot be asked again", async () => {
    // The setup guide, having saved a tenant, while a switch from the sidebar
    // is under way. Asked for by itself, the server ended on the guide's
    // tenant and the tab on the sidebar's.
    tab("http://localhost/setup");
    setCurrentTenantState("A", null);
    const to = moves();
    const s = server();
    const sidebar = switchTenant("B", null);
    const guide = switchTenantInTurn("D", tenant("D"));
    await soon();
    assert.deepEqual(s.asked, ["POST /api/tenants/B/activate"]);
    await s.answers(new Response("{}"));
    assert.deepEqual(await sidebar, { ok: true });
    assert.deepEqual(s.asked, ["POST /api/tenants/B/activate", "POST /api/tenants/D/activate"]);
    await s.answers(new Response("{}"));
    assert.deepEqual([await guide, to], [{ ok: true }, ["B", "D"]]);
    // After one that failed as well, and with its own failure for an answer.
    const failing = switchTenant("B", null);
    const after = switchTenantInTurn("E", null);
    await refuses(s, refusal("Tenant not found", 404), "D");
    await failing;
    await refuses(s, refusal("Tenant not found", 404), "D");
    assert.deepEqual(await after, { ok: false, answered: true, error: "Tenant not found" });
    assert.deepEqual(
      s.asked.slice(2).filter((asked) => asked.startsWith("POST")),
      ["POST /api/tenants/B/activate", "POST /api/tenants/E/activate"]
    );
    // With nothing under way it is the switch itself.
    const alone = switchTenantInTurn("E", null);
    await s.answers(new Response("{}"));
    assert.deepEqual([await alone, to], [{ ok: true }, ["B", "D", "E"]]);
    // Two waiting for the same switch to end still go one after the other.
    const before = s.asked.length;
    const under = switchTenant("F", null);
    const [one, two] = [switchTenantInTurn("G", null), switchTenantInTurn("H", null)];
    await s.answers(new Response("{}"));
    await under;
    assert.deepEqual(s.asked.slice(before), ["POST /api/tenants/F/activate", "POST /api/tenants/G/activate"]);
    // And a control is held back by one that is made in its turn, like by any other.
    assert.equal(await switchTenant("A", null), null);
    await s.answers(new Response("{}"));
    await one;
    assert.deepEqual(s.asked.slice(before + 2), ["POST /api/tenants/H/activate"]);
    await s.answers(new Response("{}"));
    assert.deepEqual([await two, to.slice(3)], [{ ok: true }, ["F", "G", "H"]]);
  });
});

describe("what the pages do", () => {
  /** Every source file of the app, tests aside, without its comments. */
  const src = path.resolve(process.cwd(), "src");
  const sources = (dir: string): string[] =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) return sources(file);
      return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [file] : [];
    });
  const code = (file: string) =>
    fs
      .readFileSync(file, "utf-8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");
  const having = (what: RegExp, where = src) =>
    sources(where)
      .filter((file) => what.test(code(file)))
      .map((file) => path.relative(src, file).split(path.sep).join("/"));

  it("nothing that stays on its page asks for the router's own refresh", () => {
    // It writes the address back as the router knows it, and the router is not
    // told when the tenant is taken out of it (see clearAddressTenant): a
    // reload after that went back to the tenant the tab had moved on from.
    // In whatever way it is spelt: called, taken out of the router first,
    // asked for by name.
    const routed = having(/\buseRouter\b/);
    assert.ok(routed.length >= 3, routed.join(", "));
    const asking = routed.filter((file) => /\brefresh\b/.test(code(path.join(src, file))));
    assert.deepEqual(asking, ["components/logout-button.tsx"]);
    // That one has left the page by then.
    const logout = fs.readFileSync(path.join(src, "components", "logout-button.tsx"), "utf-8");
    assert.match(logout, /router\.replace\("\/login"\);\s+router\.refresh\(\);/);
  });

  it("the sign-in page goes on by loading the page, not by the router", () => {
    // The router answers a move from what it has learnt of a link, and of
    // one it looked at after the session had ended that is "to the sign-in
    // page": signing in then went nowhere. (scripts/e2e has the real check.)
    const page = code(path.join(src, "app/login/page.tsx"));
    // In this page's place: Back from there is not the sign-in form again.
    assert.deepEqual([/\buseRouter\b/.test(page), /window\.location\.replace\(next\)/.test(page)], [false, true]);
    // On the tab's own tenant, and through the check of the path once more.
    assert.match(page, /leaveFor\(safeNextPath\(await pathKeepingTenant\(next\)\.catch\(\(\) => next\)\)\)/);
  });

  it("no page makes a tenant active, or moves the tab, by itself", () => {
    // One switch at a time for the whole tab holds only when every switch is
    // made in one place. The setup guide asked the server by itself.
    assert.deepEqual(having(/\/activate\b/, path.join(src, "app")).filter((file) => !file.startsWith("app/api/")), []);
    assert.deepEqual(having(/\/activate\b/, path.join(src, "components")), []);
    assert.deepEqual(having(/\bsetCurrentTenantState\(/), ["lib/tenant-client.ts"]);
  });
});
