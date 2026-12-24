/**
 * The tenant a tab's address names: when it is taken out, and how. And a
 * switch chosen by hand: one at a time for the whole tab.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, it, mock } from "node:test";
import { forTenant, setCurrentTenantState, switchTenant } from "./tenant-client";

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

/** The server, for the one request a switch makes. */
function server() {
  const asked: string[] = [];
  let answer: ((res: Response | Error) => void) | null = null;
  globalThis.fetch = ((url: string, init?: RequestInit) => {
    asked.push(`${init?.method} ${url}`);
    return new Promise<Response>((resolve, reject) => {
      answer = (res) => (res instanceof Error ? reject(res) : resolve(res));
      init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
    });
  }) as typeof fetch;
  return {
    asked,
    answers: (res: Response | Error) => answer?.(res),
  };
}

const realFetch = globalThis.fetch;
afterEach(() => {
  delete (globalThis as unknown as { window?: unknown }).window;
  globalThis.fetch = realFetch;
  mock.timers.reset();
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
    const s = server();
    const going = switchTenant("B", null);
    assert.deepEqual(s.asked, ["POST /api/tenants/B/activate"]);
    assert.deepEqual([t.at(), t.changes], ["/offboarding?user=a%40b.c&tenant=A", []]);
    s.answers(new Response("{}"));
    assert.deepEqual(await going, { ok: true });
    assert.deepEqual([t.at(), t.changes], ["/offboarding?user=a%40b.c", [t.own]]);
  });

  it("is not touched by a switch that is refused, or never answered", async () => {
    // Nothing was taken out, so there is nothing to put back, and no change
    // of address that could drop a link clicked in the meantime.
    const t = tab("http://localhost/tenants?tenant=A");
    setCurrentTenantState("A", null);
    const s = server();
    const refused = switchTenant("B", null);
    s.answers(new Response(JSON.stringify({ error: "Tenant not found" }), { status: 404 }));
    assert.deepEqual(await refused, { ok: false, answered: true, error: "Tenant not found" });
    const lost = switchTenant("B", null);
    s.answers(new TypeError("fetch failed"));
    assert.deepEqual(await lost, { ok: false, answered: false, error: null });
    const odd = switchTenant("B", null);
    s.answers(new Response("<html>Bad gateway</html>", { status: 502 }));
    assert.deepEqual(await odd, { ok: false, answered: true, error: null });
    assert.deepEqual([t.at(), t.changes], ["/tenants?tenant=A", []]);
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
});

describe("a switch chosen by hand", () => {
  it("is one at a time for the whole tab, whichever control asks", async () => {
    tab("http://localhost/tenants");
    setCurrentTenantState("A", null);
    const s = server();
    const first = switchTenant("B", null);
    // From the other control, while the first is on its way: not asked for.
    assert.equal(await switchTenant("C", null), null);
    assert.deepEqual(s.asked, ["POST /api/tenants/B/activate"]);
    s.answers(new Response("{}"));
    assert.deepEqual(await first, { ok: true });
    // And again afterwards, also after one that failed.
    const second = switchTenant("C", null);
    s.answers(new Response("{}", { status: 500 }));
    assert.deepEqual(await second, { ok: false, answered: true, error: null });
    const third = switchTenant("C", null);
    s.answers(new Response("{}"));
    assert.deepEqual(await third, { ok: true });
    assert.deepEqual(s.asked.slice(1), ["POST /api/tenants/C/activate", "POST /api/tenants/C/activate"]);
  });

  it("ends when the server never answers, so that both controls come back", async () => {
    tab("http://localhost/tenants");
    setCurrentTenantState("A", null);
    mock.timers.enable({ apis: ["setTimeout"] });
    const s = server();
    const hung = switchTenant("B", null);
    mock.timers.tick(19_000);
    assert.equal(await switchTenant("C", null), null);
    mock.timers.tick(1_000);
    assert.deepEqual(await hung, { ok: false, answered: false, error: null });
    const next = switchTenant("C", null);
    s.answers(new Response("{}"));
    assert.deepEqual(await next, { ok: true });
  });
});

describe("the router's own refresh", () => {
  /** Every source file of the app, tests aside. */
  const sources = (dir: string): string[] =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) return sources(file);
      return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [file] : [];
    });

  it("is asked for by nothing that stays on its page", () => {
    // It writes the address back as the router knows it, and the router is not
    // told when the tenant is taken out of it (see clearAddressTenant): a
    // reload after that went back to the tenant the tab had moved on from.
    const src = path.resolve(process.cwd(), "src");
    const asking = sources(src)
      .filter((file) => /\.refresh\(\)/.test(fs.readFileSync(file, "utf-8")))
      .map((file) => path.relative(src, file).split(path.sep).join("/"));
    assert.deepEqual(asking, ["components/logout-button.tsx"]);
    // That one has left the page by then.
    const logout = fs.readFileSync(path.join(src, "components", "logout-button.tsx"), "utf-8");
    assert.match(logout, /router\.replace\("\/login"\);\s+router\.refresh\(\);/);
  });
});
