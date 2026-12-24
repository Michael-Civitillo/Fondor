/**
 * The tenant a tab's address names: when it is taken out, and put back.
 */
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { forTenant, leaveAddressTenant, setCurrentTenantState } from "./tenant-client";

/** A tab's address bar and history, as far as the module uses them. */
function tab(href: string) {
  const location = new URL(href);
  /** The state each change of address was made with: null is what the router hears. */
  const changes: unknown[] = [];
  (globalThis as unknown as { window: unknown }).window = {
    location,
    history: {
      replaceState: (state: unknown, _title: string, url: URL | string) => {
        changes.push(state);
        location.href = String(url);
      },
    },
  };
  return {
    at: () => location.pathname + location.search,
    go: (to: string) => (location.href = new URL(to, location.href).href),
    changes,
  };
}

afterEach(() => {
  delete (globalThis as unknown as { window?: unknown }).window;
});

describe("the tenant in the address", () => {
  it("is added to a link for a new tab", () => {
    assert.equal(forTenant("/offboarding", "A"), "/offboarding?tenant=A");
    assert.equal(forTenant("/offboarding?user=a%40b.c", "A 1"), "/offboarding?user=a%40b.c&tenant=A%201");
    assert.equal(forTenant("/offboarding", null), "/offboarding");
  });

  it("is taken out as soon as another tenant is chosen, in a way the router hears of", () => {
    const t = tab("http://localhost/offboarding?user=a%40b.c&tenant=A");
    leaveAddressTenant("B");
    assert.equal(t.at(), "/offboarding?user=a%40b.c");
    assert.deepEqual(t.changes, [null]);
    // Nothing more to do once the switch has happened.
    setCurrentTenantState("B", null);
    assert.deepEqual(t.changes, [null]);
  });

  it("is put back when the switch is refused", () => {
    const t = tab("http://localhost/offboarding?user=a%40b.c&tenant=A");
    setCurrentTenantState("A", null);
    const putBack = leaveAddressTenant("B");
    putBack();
    assert.equal(t.at(), "/offboarding?user=a%40b.c&tenant=A");
    assert.deepEqual(t.changes, [null, null]);
  });

  it("is not put back for a tab that has gone on to another tenant since", () => {
    // Two switches under way at once, from the sidebar and from the list of
    // tenants: the second is answered first, and then the first is refused.
    const t = tab("http://localhost/tenants?tenant=A");
    setCurrentTenantState("A", null);
    const firstBack = leaveAddressTenant("B");
    const secondBack = leaveAddressTenant("C");
    setCurrentTenantState("C", null);
    firstBack();
    assert.equal(t.at(), "/tenants");
    // The other way round it is back until the second one is answered.
    const u = tab("http://localhost/tenants?tenant=A");
    setCurrentTenantState("A", null);
    const refused = leaveAddressTenant("B");
    leaveAddressTenant("C");
    refused();
    assert.equal(u.at(), "/tenants?tenant=A");
    setCurrentTenantState("C", null);
    assert.equal(u.at(), "/tenants");
    secondBack();
    assert.equal(u.at(), "/tenants");
  });

  it("is left alone when the address names none, or the one that was chosen", () => {
    const none = tab("http://localhost/groups?q=x");
    leaveAddressTenant("B")();
    assert.deepEqual([none.at(), none.changes], ["/groups?q=x", []]);
    const same = tab("http://localhost/groups?tenant=B");
    leaveAddressTenant("B")();
    assert.deepEqual([same.at(), same.changes], ["/groups?tenant=B", []]);
  });

  it("is not put back on another page, or over a tenant named since", () => {
    const moved = tab("http://localhost/offboarding?tenant=A");
    setCurrentTenantState("A", null);
    const putBack = leaveAddressTenant("B");
    moved.go("/groups");
    putBack();
    assert.equal(moved.at(), "/groups");

    const named = tab("http://localhost/offboarding?tenant=A");
    const back = leaveAddressTenant("B");
    named.go("/offboarding?tenant=C");
    back();
    assert.equal(named.at(), "/offboarding?tenant=C");
  });

  it("is taken out when the tab moves to another tenant by itself", () => {
    // Not chosen by hand: the tenant was deleted, say, and the tab took the next.
    const t = tab("http://localhost/audit?tenant=A");
    setCurrentTenantState("B", null);
    assert.deepEqual([t.at(), t.changes], ["/audit", [null]]);
    // And stays when the tab is on the tenant it names.
    const same = tab("http://localhost/audit?tenant=A");
    setCurrentTenantState("A", null);
    assert.deepEqual([same.at(), same.changes], ["/audit?tenant=A", []]);
  });
});
