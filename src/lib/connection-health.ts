import type { Tenant } from "./tenant-types";
import type { PreflightResult } from "./preflight";
import type { ApiProbe, AdminRole } from "./admin-sdk";
import { dataPath } from "./data-dir";
import { readJsonObjectFileCached, writeJsonFileAtomic, withFileLock } from "./json-store";
import {
  connectionIsHealthy,
  diagnoseCheckError,
  type DiagnosisKind,
} from "./connection-diagnosis";
import { inspectKeyFileAt } from "./credential-files";
import { normalisePermissionSet, type PermissionSet } from "./required-scopes";
import { getTenants } from "./tenants-server";

/**
 * What the last connection check found for each tenant, kept on disk.
 *
 * A check costs a token request per permission, so nothing runs one just to
 * draw a page. But the dashboard wants to say "connected", and a page wants
 * to say "this needs a permission you have not authorised" before the admin
 * presses a button, not after. Both read this: the result of the last check
 * that really ran, with when it ran.
 *
 * It is a record of a moment. An admin can change the delegation entry in
 * Google a minute later and nothing here will know until the next check, so
 * everything that shows it also shows its age, and it goes stale: after a day
 * when all was well, much sooner when it was not (healthIsStale). The
 * dashboard runs a new check when it opens on a stale one.
 *
 * Nothing secret is stored: scope names, the service account's address and
 * client ID, and Google's error text for a refused scope.
 */

export interface ConnectionHealth {
  checkedAt: string;
  permissionSet: PermissionSet;
  adminEmail: string;
  serviceAccountEmail: string | null;
  serviceAccountClientId: string | null;
  projectId: string | null;
  diagnosis: DiagnosisKind;
  /** Scopes Google issued a token for. */
  granted: string[];
  /** Scopes Google said are not authorised. */
  missing: string[];
  /**
   * Scopes the check got no clear answer for: a dropped connection, say.
   * Nothing is known about these, and nothing may be claimed.
   */
  unclear: string[];
  apis: ApiProbe[];
  adminRole: AdminRole | null;
  suggestedSet: PermissionSet | null;
  /** Set when the check could not run at all (no key at the path, say). */
  error: string | null;
}

interface StoredHealth extends ConnectionHealth {
  /** What the record was a check OF. A tenant edited since has no record. */
  subject: string;
}

/** Read on each use: the data folder is the server's to set, and tests move it. */
export function connectionHealthPath(): string {
  return dataPath("connection-health.json");
}
const ERROR_CHARS = 300;

function subjectOf(tenant: Tenant): string {
  return [
    tenant.credentialsFile,
    tenant.adminEmail.toLowerCase(),
    normalisePermissionSet(tenant.permissionSet),
  ].join("|");
}

function readAll(): Record<string, StoredHealth> {
  const parsed = readJsonObjectFileCached(connectionHealthPath());
  const tenants = parsed?.tenants;
  return tenants && typeof tenants === "object" && !Array.isArray(tenants)
    ? (tenants as Record<string, StoredHealth>)
    : {};
}

function isStored(value: unknown): value is StoredHealth {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.subject === "string" &&
    typeof v.checkedAt === "string" &&
    typeof v.diagnosis === "string" &&
    Array.isArray(v.granted) &&
    Array.isArray(v.missing)
  );
}

/**
 * The last check of this tenant as it is configured now, or null: never
 * checked, or its key, admin address or permission set changed since.
 */
export function readConnectionHealth(tenant: Tenant): ConnectionHealth | null {
  let stored: unknown;
  try {
    stored = readAll()[tenant.id];
  } catch {
    return null;
  }
  if (!isStored(stored) || stored.subject !== subjectOf(tenant)) return null;
  const { subject: _subject, ...health } = stored;
  void _subject;
  return {
    ...health,
    unclear: Array.isArray(health.unclear) ? health.unclear : [],
    apis: Array.isArray(health.apis) ? health.apis : [],
    adminRole: health.adminRole ?? null,
    suggestedSet: health.suggestedSet ?? null,
    error: health.error ?? null,
  };
}

const MINUTE_MS = 60_000;
/** All was well: once a day is enough. */
const RECHECK_HEALTHY_MS = 24 * 60 * MINUTE_MS;
/**
 * It works, with something left out: a permission not authorised, an API
 * switched off. That can be how the admin wants it, so not on every visit.
 */
const RECHECK_PARTIAL_MS = 60 * MINUTE_MS;
/** It did not work at all, or could not tell: as soon as that may have changed. */
const RECHECK_BROKEN_MS = 5 * MINUTE_MS;

/**
 * Whether a result is old enough to be worth checking again. Judged by the
 * server, whose clock wrote it: a browser's own clock can be hours out.
 */
export function healthIsStale(health: ConnectionHealth, now: number = Date.now()): boolean {
  const age = now - Date.parse(health.checkedAt);
  // Unreadable, or from the future: the server's clock was put right since.
  if (!(age >= 0)) return true;
  if (connectionIsHealthy(health)) return age > RECHECK_HEALTHY_MS;
  return health.diagnosis === "ok" || health.diagnosis === "missing"
    ? age > RECHECK_PARTIAL_MS
    : age > RECHECK_BROKEN_MS;
}

/** For each tenant, the order number of the check whose result is stored. */
const recordedOrder = new Map<string, number>();

/**
 * Write down what a check found. Never throws: a full disk must not turn a
 * check that worked into one that failed.
 *
 * `order` is the check's place in the order they were started in. Nothing is
 * written when a check that started later has already been recorded, or when
 * the tenant was edited or removed while this one ran: what it found is then
 * about something that no longer is.
 */
export async function recordConnectionHealth(
  tenant: Tenant,
  outcome: { result: PreflightResult } | { error: string },
  order: number
): Promise<void> {
  const permissionSet = normalisePermissionSet(tenant.permissionSet);
  const health: StoredHealth =
    "result" in outcome
      ? {
          subject: subjectOf(tenant),
          checkedAt: outcome.result.checkedAt,
          permissionSet,
          adminEmail: outcome.result.adminEmail,
          serviceAccountEmail: outcome.result.serviceAccountEmail,
          serviceAccountClientId: outcome.result.serviceAccountClientId,
          projectId: outcome.result.projectId,
          diagnosis: outcome.result.diagnosis,
          granted: outcome.result.results.filter((r) => r.authorized).map((r) => r.scope),
          missing: outcome.result.results
            .filter((r) => r.answer === "refused")
            .map((r) => r.scope),
          unclear: outcome.result.results
            .filter((r) => !r.authorized && r.answer !== "refused")
            .map((r) => r.scope),
          apis: outcome.result.apis,
          adminRole: outcome.result.adminRole,
          suggestedSet: outcome.result.suggestedSet,
          error: null,
        }
      : {
          subject: subjectOf(tenant),
          checkedAt: new Date().toISOString(),
          permissionSet,
          adminEmail: tenant.adminEmail,
          serviceAccountEmail: null,
          serviceAccountClientId: null,
          projectId: null,
          diagnosis: diagnoseCheckError(outcome.error),
          granted: [],
          missing: [],
          unclear: [],
          apis: [],
          adminRole: null,
          suggestedSet: null,
          error: outcome.error.slice(0, ERROR_CHARS),
        };
  try {
    await withFileLock(connectionHealthPath(), async () => {
      if ((recordedOrder.get(tenant.id) ?? 0) > order) return;
      const tenants = getTenants();
      const current = tenants.find((t) => t.id === tenant.id);
      if (!current || subjectOf(current) !== health.subject) return;

      const all = readAll();
      all[tenant.id] = health;
      // Keep only tenants that still exist, so the file can't grow with
      // every tenant that was ever added and removed.
      const live = new Set(tenants.map((t) => t.id));
      for (const id of Object.keys(all)) {
        if (!live.has(id)) delete all[id];
      }
      for (const id of recordedOrder.keys()) {
        if (!live.has(id)) recordedOrder.delete(id);
      }
      await writeJsonFileAtomic(connectionHealthPath(), { version: 1, tenants: all });
      recordedOrder.set(tenant.id, order);
    });
  } catch (e) {
    console.warn(
      `[connection-health] could not save the result of a connection check: ${
        e instanceof Error ? e.message : String(e)
      }`
    );
  }
}

/** Drop what is kept about a tenant that has been deleted. Never throws. */
export async function forgetConnectionHealth(tenantId: string): Promise<void> {
  recordedOrder.delete(tenantId);
  try {
    await withFileLock(connectionHealthPath(), async () => {
      const all = readAll();
      if (!(tenantId in all)) return;
      delete all[tenantId];
      await writeJsonFileAtomic(connectionHealthPath(), { version: 1, tenants: all });
    });
  } catch (e) {
    console.warn(
      `[connection-health] could not drop the record of a deleted tenant: ${
        e instanceof Error ? e.message : String(e)
      }`
    );
  }
}

/** Whether Google access is set up at all, and from where. */
export type ConnectionSource = "tenant" | "environment" | "none";

/**
 * With no tenants, an install can still run on credentials given to the
 * server in its environment. That is a complete setup, and must not be told
 * to "finish setup".
 *
 * Only with a real key behind it, though. An example environment file copied
 * as it stands sets both variables to placeholders, and taking those for a
 * setup hid the way to the guide from exactly the people who need it.
 */
export function environmentCredentialsConfigured(): boolean {
  const keyFile = process.env.GOOGLE_WORKSPACE_CLI_CREDENTIALS_FILE?.trim();
  if (!keyFile || !process.env.GOOGLE_WORKSPACE_ADMIN_EMAIL?.trim()) return false;
  return inspectKeyFileAt(keyFile).ok;
}
