"use client";

import { useSyncExternalStore } from "react";
import type { Tenant } from "./tenant-types";

/**
 * Client-side helper for tracking the *currently selected* tenant in the UI
 * and ensuring every API request the UI makes includes a tenantId.
 *
 * The server uses this to make sure the action runs against the tenant the
 * user is looking at — not "whatever happens to be active in tenants.json
 * right now", which can change between page-load and button-click if the user
 * has another tab open or another admin switches tenants.
 */

let _currentTenantId: string | null = null;
let _currentTenant: Tenant | null = null;
let _generation = 0;
const listeners = new Set<(id: string | null) => void>();
const tenantsChangedListeners = new Set<() => void>();

/**
 * Monotonic counter bumped on every tenant-state write. Async flows snapshot
 * it before a fetch and compare after: if it moved, someone (the switcher, a
 * bootstrap in another effect) changed tenants mid-flight and the fetched
 * snapshot is stale — applying it would silently revert the newer selection.
 */
export function tenantStateGeneration(): number {
  return _generation;
}

function notify() {
  for (const fn of listeners) fn(_currentTenantId);
}

const TENANT_PARAM = "tenant";

/** The tenant the page's address names, when it was opened from another tab. */
function tenantInAddress(): string | null {
  if (typeof window === "undefined") return null;
  return new URLSearchParams(window.location.search).get(TENANT_PARAM);
}

/**
 * Take the tenant out of this tab's address, without telling the router.
 *
 * The entry keeps its own state. That carries the router's mark, and a change
 * so marked is one the router takes for its own and never hears of. It has to
 * be that way: told (a null state), the router takes the change for a move,
 * and drops one that is under way. A link clicked while a switch was being
 * answered then went nowhere, whether the switch was accepted or refused.
 *
 * The price: the router still has the old address, and writes it back when it
 * is asked to render this same page anew (its refresh). No page asks for that
 * while it stays; tenant-client.test.ts reads them all to make sure.
 */
function clearAddressTenant() {
  const url = new URL(window.location.href);
  url.searchParams.delete(TENANT_PARAM);
  try {
    window.history.replaceState(window.history.state, "", url);
  } catch {
    // A browser may refuse a change of address (some count them). The tab
    // moves all the same: what is lost is that a reload stays on its tenant.
  }
}

/**
 * `path` with the tenant it is about, for a link that opens a new tab. A new
 * tab has no tenant yet and takes the one the server has active, which need
 * not be the one of the tab with the link: "Offboard…" next to one tenant's
 * account opened the page on another tenant.
 */
export function forTenant(path: string, tenantId: string | null): string {
  if (!tenantId) return path;
  return `${path}${path.includes("?") ? "&" : "?"}${TENANT_PARAM}=${encodeURIComponent(tenantId)}`;
}

/**
 * `path` as this tab has to load it to be on its own tenant afterwards.
 *
 * A page that is loaded takes the tenant the server has active, unless its
 * address names one. That is another tenant when a colleague, or another tab,
 * has switched since: the sign-in page, loading the page that was asked for,
 * put the tab on that one without a word, and the next thing done there was
 * for the wrong tenant. So the path names this tab's tenant when the server
 * is not on it, or does not say. When it is, the address has nothing to add.
 * A path that names a tenant itself is left as it is.
 */
export async function pathKeepingTenant(path: string): Promise<string> {
  const mine = _currentTenantId;
  if (!mine) return path;
  const url = new URL(path, "http://tab.invalid");
  if (url.searchParams.has(TENANT_PARAM)) return path;
  if ((await askActiveTenant()) === mine) return path;
  url.searchParams.set(TENANT_PARAM, mine);
  return `${url.pathname}${url.search}${url.hash}`;
}

/**
 * Set the current tenant id and full object together, then notify subscribers.
 *
 * Setting BOTH before notifying is deliberate: `useCurrentTenant`'s subscriber
 * reads `_currentTenant` at notify time, so updating the id first and the object
 * second (two separate setters) made the hook briefly return the NEW id paired
 * with the OLD/`null` tenant — which surfaced the wrong "Running against …"
 * tenant in confirmation dialogs. Always go through this setter.
 */
export function setCurrentTenantState(
  id: string | null,
  tenant: Tenant | null
) {
  // Moved on from the tenant the address names: a reload must not go back.
  // Now, and not when a switch is chosen: until the server has answered, the
  // tab is still on the tenant its address names, and a reload stays on it.
  const named = tenantInAddress();
  if (named && named !== id) clearAddressTenant();
  // "Still on the tenant from before" is over once the tab is on another.
  if (id !== _currentTenantId) setSwitchFailure(null);
  _currentTenantId = id;
  _currentTenant = tenant;
  _generation++;
  notify();
}

// ---------------------------------------------------------------------------
// A switch chosen by hand
// ---------------------------------------------------------------------------

/** For a request that only writes a line of settings: after this, it is not coming. */
const SWITCH_TIMEOUT_MS = 20_000;
/** For asking the server afterwards which tenant it has. */
const ASK_TIMEOUT_MS = 5_000;

/** The switch under way: where to, and a promise that is kept when it has ended. */
let _switching: { to: string; ended: Promise<void> } | null = null;
const switchingListeners = new Set<() => void>();

function tellSwitching() {
  for (const fn of switchingListeners) fn();
}

/** Told when a switch begins and when it has ended: a control is off in between. */
export function subscribeSwitching(fn: () => void): () => void {
  switchingListeners.add(fn);
  return () => {
    switchingListeners.delete(fn);
  };
}

/** The tenant a switch chosen by hand is going to, until it has ended. Null with none under way. */
export function switchingTo(): string | null {
  return _switching?.to ?? null;
}

export function useSwitchingTo(): string | null {
  return useSyncExternalStore(subscribeSwitching, switchingTo, () => null);
}

export type SwitchResult =
  | { ok: true }
  /**
   * `answered`: something answered with an error, and `error` is what it
   * said for itself, if anything. Otherwise no answer came. The tab is where
   * it was either way, and the server was not on the chosen tenant when it
   * was asked afterwards; whether a request that got no answer is still
   * going to arrive is not known.
   */
  | { ok: false; answered: boolean; error: string | null };
export type SwitchFailure = Extract<SwitchResult, { ok: false }>;

let _switchFailure: SwitchFailure | null = null;
const failureListeners = new Set<() => void>();

function setSwitchFailure(failure: SwitchFailure | null) {
  if (_switchFailure === failure) return;
  _switchFailure = failure;
  for (const fn of failureListeners) fn();
}

/**
 * The last switch, when it did not go through: until the next one begins or
 * the tab is on another tenant. For the sidebar, which is always there. The
 * control that asked may be gone by the time the answer comes: a switch begun
 * in the list of tenants and refused after a link was followed said nothing
 * anywhere, and the admin carried on in the tenant from before.
 */
export function useSwitchFailure(): SwitchFailure | null {
  return useSyncExternalStore(subscribeSwitchFailure, switchFailure, () => null);
}

/** Told when there is such a switch, and when there no longer is. */
export function subscribeSwitchFailure(fn: () => void): () => void {
  failureListeners.add(fn);
  return () => {
    failureListeners.delete(fn);
  };
}

/** The same for code outside components. */
export function switchFailure(): SwitchFailure | null {
  return _switchFailure;
}

/** Which tenant the server has active: null for none, undefined when it does not say. */
async function askActiveTenant(): Promise<string | null | undefined> {
  const limit = new AbortController();
  const timer = setTimeout(() => limit.abort(), ASK_TIMEOUT_MS);
  try {
    const res = await fetch("/api/tenants", { cache: "no-store", signal: limit.signal });
    if (!res.ok) return undefined;
    const data = await res.json();
    return typeof data?.activeTenantId === "string" ? data.activeTenantId : null;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Make `id` the server's active tenant and move this tab to it. Resolves with
 * null, having asked for nothing, while another switch is under way.
 *
 * One at a time for the whole tab, whichever control asks. The sidebar and
 * the list of tenants each used to hold back only their own second switch:
 * with one from each under way, the server ended on the one it handled last
 * and the tab on the one answered last, which need not be the same one.
 */
export function switchTenant(id: string, tenant: Tenant | null): Promise<SwitchResult | null> {
  return _switching ? Promise.resolve(null) : makeSwitch(id, tenant);
}

/**
 * The same for a caller that is not a control and cannot be asked again, such
 * as the setup guide having saved a tenant: in its turn, after whatever
 * switch is under way. (The guide used to ask the server by itself. With a
 * switch from the sidebar under way, the server ended on the guide's tenant
 * and the tab on the sidebar's.)
 */
export async function switchTenantInTurn(id: string, tenant: Tenant | null): Promise<SwitchResult> {
  // Looked at again after each: somebody else in turn may have begun first.
  while (_switching) await _switching.ended;
  return makeSwitch(id, tenant);
}

/** The switch itself. Only with none under way: it is under way from the first line on. */
async function makeSwitch(id: string, tenant: Tenant | null): Promise<SwitchResult> {
  let end = () => {};
  _switching = { to: id, ended: new Promise<void>((resolve) => (end = resolve)) };
  tellSwitching();
  // Both controls are off until this ends, so it has to end.
  const limit = new AbortController();
  const timer = setTimeout(() => limit.abort(), SWITCH_TIMEOUT_MS);
  let failure: SwitchFailure | null = null;
  try {
    setSwitchFailure(null);
    let res: Response | null = null;
    try {
      res = await fetch(`/api/tenants/${id}/activate`, {
        method: "POST",
        signal: limit.signal,
      });
    } catch {
      // No answer: it never came, or not within the limit.
    }
    // What a refusal says for itself, when it does: the tenant is gone, the
    // session has ended. Read within the same limit, body and all.
    let said: string | null = null;
    if (res && !res.ok) {
      const data = await res.json().catch(() => null);
      if (typeof data?.error === "string") said = data.error;
    }
    clearTimeout(timer);
    // Only "yes" says that the server switched, and only the server says
    // that it did not. No answer is not a refusal: the request may have
    // arrived. Neither is an error, whoever wrote it and in whatever words:
    // a gateway that gave up waiting says `{"error": "Gateway Timeout"}` as
    // the app says `{"error": "Tenant not found"}`. Taken for a refusal, it
    // had the tab say that the switch had failed, and be on the other
    // tenant after its next reload. So the server is asked which one it has.
    if (!res?.ok && (await askActiveTenant()) !== id) {
      failure = { ok: false, answered: res !== null, error: said };
      return failure;
    }
    setCurrentTenantState(id, tenant);
    return { ok: true };
  } finally {
    clearTimeout(timer);
    // Over before anybody waiting for the end is told so.
    _switching = null;
    end();
    tellSwitching();
    // After the controls are back, so that the line appears with them.
    if (failure) setSwitchFailure(failure);
  }
}

export function subscribeTenantId(fn: (id: string | null) => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

/**
 * Broadcast that the set of tenants (not just the active one) changed — added,
 * deleted, or renamed. The sidebar switcher lives in the persistent layout and
 * never remounts on client navigation, so it subscribes to this to re-fetch its
 * list instead of showing stale names until a full reload.
 */
export function notifyTenantsChanged() {
  // A list fetched before the change is out of date: the next load starts afresh.
  _listInflight = null;
  for (const fn of tenantsChangedListeners) fn();
}

// ---------------------------------------------------------------------------
// The tenant list, fetched once for every part of the page that needs it
// ---------------------------------------------------------------------------

export type TenantListStatus = "loading" | "loaded" | "error";

interface TenantListSnapshot {
  tenants: Tenant[];
  status: TenantListStatus;
}

let _list: TenantListSnapshot = { tenants: [], status: "loading" };
let _listInflight: Promise<void> | null = null;
const listListeners = new Set<() => void>();
const SERVER_LIST: TenantListSnapshot = { tenants: [], status: "loading" };

function setList(next: TenantListSnapshot) {
  _list = next;
  for (const fn of listListeners) fn();
}

/**
 * Bring the current tenant up to date with a list the server just sent.
 *
 * A tab stays on the tenant it is on. The server keeps one active tenant for
 * everybody, so taking that over moved an admin to another tenant because a
 * colleague had switched on their own machine: a running scan or bulk job was
 * stopped and its results cleared, and the next thing they did would have
 * been for the wrong tenant. The server's is taken only by a tab that has
 * none yet, or whose tenant is gone.
 *
 * `genBefore` is the generation from before the request: an answer that was
 * overtaken by a switch says nothing about which tenant to be on.
 */
export function syncCurrentTenant(
  tenants: readonly Tenant[],
  serverActiveId: string | null,
  genBefore: number
): void {
  const mine = tenants.find((t) => t.id === _currentTenantId);
  if (mine) {
    // Its latest details, such as a new name. Only when something changed: a
    // write is news to everything that watches the tenant.
    if (!sameTenantDetails(mine, _currentTenant)) setCurrentTenantState(mine.id, mine);
    return;
  }
  if (_generation !== genBefore) return;
  const named = _generation === 0 ? tenantInAddress() : null;
  const next =
    tenants.find((t) => t.id === named) ?? tenants.find((t) => t.id === serverActiveId) ?? null;
  // The first answer is always written: it is what marks the state as known.
  if (_generation === 0 || (next?.id ?? null) !== _currentTenantId) {
    setCurrentTenantState(next?.id ?? null, next);
  }
}

/**
 * Fetch the tenant list. Callers at the same moment share one request (the
 * sidebar, the bootstrap and a page used to make three). A failed request
 * keeps the last good list.
 */
export function loadTenantList(): Promise<void> {
  if (_listInflight) return _listInflight;
  const request: Promise<void> = fetchTenantList(_generation).finally(() => {
    if (_listInflight === request) _listInflight = null;
  });
  _listInflight = request;
  return request;
}

async function fetchTenantList(genBefore: number): Promise<void> {
  try {
    const r = await fetch("/api/tenants", { cache: "no-store" });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const data = await r.json();
    const tenants: Tenant[] = Array.isArray(data?.tenants) ? data.tenants : [];
    const activeId: string | null =
      typeof data?.activeTenantId === "string" ? data.activeTenantId : null;
    setList({ tenants, status: "loaded" });
    syncCurrentTenant(tenants, activeId, genBefore);
  } catch {
    // Stale beats wrong-tenant: keep what was there.
    setList({ tenants: _list.tenants, status: _list.status === "loaded" ? "loaded" : "error" });
  }
}

function sameTenantDetails(a: Tenant, b: Tenant | null): boolean {
  return (
    !!b &&
    a.id === b.id &&
    a.name === b.name &&
    a.color === b.color &&
    a.adminEmail === b.adminEmail &&
    a.credentialsFile === b.credentialsFile &&
    // What pages say they can and can't do hangs on these two.
    (a.permissionSet ?? "full") === (b.permissionSet ?? "full") &&
    Boolean(a.hasGeminiApiKey) === Boolean(b.hasGeminiApiKey)
  );
}

/** Whether the tenant list has loaded, for code outside components. */
export function tenantListStatus(): TenantListStatus {
  return _list.status;
}

/** The tenant list and whether it has loaded, for components. */
export function useTenantList(): TenantListSnapshot {
  return useSyncExternalStore(
    (fn) => {
      listListeners.add(fn);
      return () => {
        listListeners.delete(fn);
      };
    },
    () => _list,
    () => SERVER_LIST
  );
}

/**
 * Why a multi-step run may not start pinned to `tenantId`, or null when it
 * may. A null pin sends no tenant at all, and the server then uses whichever
 * tenant is active in its own settings, which, while the list is still
 * loading, need not be the one the page is about to show. Once the list has
 * loaded empty, null is right: the install runs on environment credentials.
 */
export function tenantPinProblem(tenantId: string | null): string | null {
  if (tenantId) return null;
  if (_list.status !== "loaded") {
    // And ask for it, so "in a moment" is true.
    void loadTenantList();
    return "The tenant list is still loading — try again in a moment.";
  }
  return _list.tenants.length === 0
    ? null
    : "No tenant is selected — pick one in the sidebar first.";
}

export function subscribeTenantsChanged(fn: () => void): () => void {
  tenantsChangedListeners.add(fn);
  return () => {
    tenantsChangedListeners.delete(fn);
  };
}

/**
 * fetch() wrapper that injects the current tenant id as the x-tenant-id
 * header — UNLESS the caller has already set a tenant id explicitly.
 *
 * Pass `tenantIdOverride` when running multi-step flows (e.g. bulk operations)
 * to pin every request to the tenant that was active at the start, so a tab
 * switch mid-flow can't redirect later requests to a different tenant.
 */
export async function tfetch(
  input: string,
  init: RequestInit = {},
  tenantIdOverride?: string | null
): Promise<Response> {
  const headers = new Headers(init.headers);
  if (!headers.has("x-tenant-id")) {
    const id = tenantIdOverride ?? _currentTenantId;
    if (id) headers.set("x-tenant-id", id);
  }
  return fetch(input, { ...init, headers });
}

function subscribeStore(onStoreChange: () => void): () => void {
  return subscribeTenantId(() => onStoreChange());
}

/**
 * React hook returning the currently selected tenant. Updates whenever the
 * tenant switcher changes, so dialogs can show "running against X" live.
 *
 * Built on useSyncExternalStore so a tenant change that lands between the
 * initial render and subscription (e.g. the bootstrap fetch resolving during
 * hydration) is picked up when React re-checks the snapshot on subscribe —
 * the old set-state-in-effect version stayed stale until the NEXT change.
 */
export function useCurrentTenant(): { id: string | null; tenant: Tenant | null } {
  const id = useSyncExternalStore(
    subscribeStore,
    () => _currentTenantId,
    () => null
  );
  const tenant = useSyncExternalStore(
    subscribeStore,
    () => _currentTenant,
    () => null
  );
  return { id, tenant };
}
