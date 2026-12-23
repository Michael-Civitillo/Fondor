"use client";

import { useEffect, useSyncExternalStore } from "react";
import type { ConnectionHealth, ConnectionSource } from "./connection-health";
import type { PreflightResult } from "./preflight";
import type { PermissionSet } from "./required-scopes";
import {
  subscribeTenantId,
  subscribeTenantsChanged,
  useCurrentTenant,
  useTenantList,
} from "./tenant-client";

/**
 * What the browser knows about the current tenant's connection to Google:
 * the stored result of the last connection check, fetched once per tenant
 * and shared by everything on the page that shows it (the dashboard's
 * status, the notice above each page).
 *
 * Reading it never talks to Google. `runConnectionCheck` does, and is only
 * called where a person asked for a check or where a page says it runs one.
 */

export interface ConnectionSnapshot {
  /** "idle" until the first answer for this tenant is asked for. */
  status: "idle" | "loading" | "loaded" | "error";
  /** The tenant this describes; null with no tenant selected. */
  tenantId: string | null;
  source: ConnectionSource;
  permissionSet: PermissionSet;
  health: ConnectionHealth | null;
  /**
   * The stored result is old: the dashboard runs a new check, and a fault of
   * the moment is no longer shown. The server says so, by its own clock.
   */
  stale: boolean;
  /** Whether a Gemini key exists for the AI features. */
  ai: boolean;
  /** Whether a Security Check has ever finished on this install. */
  firstScanDone: boolean;
  /** A real check is running right now. */
  checking: boolean;
}

const EMPTY: ConnectionSnapshot = {
  status: "idle",
  tenantId: null,
  source: "none",
  permissionSet: "full",
  health: null,
  stale: false,
  ai: false,
  firstScanDone: true,
  checking: false,
};

let snapshot: ConnectionSnapshot = EMPTY;
/**
 * Bumped whenever what is known must be thrown away or read again: the
 * tenant changed, or a check just finished. An answer that was asked for
 * under an older number is dropped, so a slow one can't overwrite a newer.
 */
let generation = 0;
let inflight: { generation: number; request: Promise<void> } | null = null;
/** The tenant the page is on, as the last reader asked for it. */
let wanted: string | null = null;
/** When the status was last read, for deciding whether to read it again. */
let readAt = 0;
/**
 * The newest check of each tenant one is running for right now, by number.
 * Checks of one tenant can overlap, and only the newest one's answer counts.
 */
const checksRunning = new Map<string, number>();
let checksStarted = 0;
const listeners = new Set<() => void>();

function set(next: ConnectionSnapshot) {
  // Worked out here, not carried along: forgetting what is known (a tenant
  // switch) must not forget that a check is still running.
  const describes = next.tenantId ?? wanted;
  snapshot = { ...next, checking: describes !== null && checksRunning.has(describes) };
  for (const fn of listeners) fn();
}

/** Forget what is known: the tenant changed, or its settings did. */
function invalidate() {
  generation++;
  inflight = null;
  set({ ...EMPTY });
}

let wired = false;
function wire() {
  if (wired) return;
  wired = true;
  subscribeTenantId(invalidate);
  subscribeTenantsChanged(invalidate);
}

/** After a failed read, one more try: a server that was restarting is back by then. */
const RETRY_AFTER_MS = 5_000;

/**
 * Read the stored status for `tenantId` (null: whatever the server uses).
 * One request is shared by everyone who asks while it is running; `force`
 * asks again regardless, for when the answer is known to have changed.
 */
export function loadConnection(
  tenantId: string | null,
  opts: { force?: boolean; retry?: boolean } = {}
): Promise<void> {
  wire();
  wanted = tenantId;
  if (opts.force) {
    generation++;
    inflight = null;
  }
  if (inflight && inflight.generation === generation) return inflight.request;
  const mine = generation;
  if (snapshot.status !== "loaded") set({ ...snapshot, status: "loading", tenantId });
  const request: Promise<void> = (async () => {
    try {
      const res = await fetch("/api/admin/connection-health", {
        cache: "no-store",
        headers: tenantId ? { "x-tenant-id": tenantId } : undefined,
      });
      const data = await res.json();
      if (mine !== generation) return;
      if (!res.ok) throw new Error(data?.error ?? `HTTP ${res.status}`);
      readAt = Date.now();
      const health = (data.health as ConnectionHealth | null) ?? null;
      // Told as an age and kept as a time by this browser's clock, so "2
      // minutes ago" is right whatever that clock says.
      if (health && typeof data.ageMs === "number") {
        health.checkedAt = new Date(readAt - data.ageMs).toISOString();
      }
      set({
        status: "loaded",
        tenantId: typeof data.tenantId === "string" ? data.tenantId : null,
        source:
          data.source === "tenant" || data.source === "environment" ? data.source : "none",
        permissionSet: data.permissionSet === "audit" ? "audit" : "full",
        health,
        stale: data.stale === true,
        ai: data.ai === true,
        firstScanDone: data.firstScanDone !== false,
        checking: false,
      });
    } catch {
      if (mine !== generation) return;
      // A routine re-read that failed takes nothing away from what is known.
      if (snapshot.status === "loaded" && !opts.force) return;
      // Unknown is not broken: nothing that reads this may treat a failed
      // fetch as "not connected".
      set({ ...snapshot, status: "error" });
      if (!opts.retry) {
        setTimeout(() => {
          if (mine === generation && snapshot.status === "error") {
            void loadConnection(wanted, { retry: true });
          }
        }, RETRY_AFTER_MS);
      }
    }
  })().finally(() => {
    if (inflight?.request === request) inflight = null;
  });
  inflight = { generation: mine, request };
  return request;
}

/** Going by a status older than this, a page asks for it again when it opens. */
const REREAD_AFTER_MS = 60_000;

/**
 * For every change of page: read the status again if the last read failed or
 * is more than a minute old. One small file on the server, so it costs next to
 * nothing, and without it a warning that has since been dealt with (in
 * another tab, by the dashboard, or by the network coming back) would stay up
 * for as long as the tab is open.
 */
export function refreshConnection(): void {
  if (
    snapshot.status === "error" ||
    (snapshot.status === "loaded" && Date.now() - readAt > REREAD_AFTER_MS)
  ) {
    void loadConnection(wanted);
  }
}

export type CheckOutcome =
  | { ok: true; result: PreflightResult }
  | { ok: false; error: string };

/**
 * Run a real connection check for a tenant (a round of token requests to
 * Google, written to the audit log), then re-read the stored status so every
 * part of the page shows the new result.
 *
 * The tenant checked need not be the one the page is on (the Tenants page
 * checks any of them). What is re-read afterwards is always the page's own
 * tenant, so the shared status never comes to describe another one.
 *
 * Null when another check of the same tenant was started while this one ran:
 * this answer is then out of date, and the other one is on its way.
 */
export async function runConnectionCheck(tenantId: string): Promise<CheckOutcome | null> {
  wire();
  const mine = ++checksStarted;
  checksRunning.set(tenantId, mine);
  set(snapshot);
  let outcome: CheckOutcome;
  try {
    const res = await fetch(
      `/api/admin/preflight-scopes?tenantId=${encodeURIComponent(tenantId)}&fresh=1`,
      { headers: { "x-tenant-id": tenantId }, cache: "no-store" }
    );
    const json = await res.json();
    outcome =
      res.ok && json.success
        ? { ok: true, result: json.data as PreflightResult }
        : { ok: false, error: json.error ?? "The connection check failed" };
  } catch (e) {
    outcome = {
      ok: false,
      error: e instanceof Error ? e.message : "Could not reach the server",
    };
  }
  if (checksRunning.get(tenantId) !== mine) return null;
  checksRunning.delete(tenantId);
  set(snapshot);
  // Forced: a read that was already on its way may have left before the
  // check wrote its result down.
  await loadConnection(wanted, { force: true });
  return outcome;
}

/** What is known right now, for code outside components. */
export function currentConnection(): ConnectionSnapshot {
  return snapshot;
}

function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

/**
 * The connection status of the tenant the page is on. Loads it the first
 * time something asks, once the tenant list is known.
 */
export function useConnection(): ConnectionSnapshot {
  const { id } = useCurrentTenant();
  const list = useTenantList();
  const current = useSyncExternalStore(subscribe, () => snapshot, () => EMPTY);
  useEffect(() => {
    // Not before the tenant list has loaded: until then "no tenant selected"
    // only means "not known yet", and the answer would be for the wrong one.
    if (list.status !== "loaded") return;
    if (current.status === "idle") void loadConnection(id);
  }, [id, list.status, current.status]);
  return current;
}

/** How long ago a check ran, in the few words a status line has room for. */
export function checkedAgo(checkedAt: string, now: number = Date.now()): string {
  const then = Date.parse(checkedAt);
  if (!Number.isFinite(then)) return "at an unknown time";
  const minutes = Math.max(0, Math.round((now - then) / 60_000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"} ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? "" : "s"} ago`;
  const days = Math.round(hours / 24);
  return `${days} day${days === 1 ? "" : "s"} ago`;
}
