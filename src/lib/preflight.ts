import {
  DIRECTORY_USER_READONLY_SCOPE,
  DIRECTORY_USER_SCOPE,
  normalisePermissionSet,
  REQUIRED_SCOPES,
  scopesForSet,
  type PermissionSet,
} from "./required-scopes";
import { JWT } from "google-auth-library";
import { readFileSync } from "fs";
import type { Tenant } from "./tenant-types";
import {
  diagnose,
  tokenAnswerOf,
  type DiagnosisKind,
  type TokenAnswer,
} from "./connection-diagnosis";
import { withDeadline } from "./deadline";
import { probeEnabledApis, type ApiProbe, type AdminRole } from "./admin-sdk";
import { recordConnectionHealth } from "./connection-health";
import { projectIdOfKey } from "./service-account-key";

/**
 * Pre-flight check for a tenant's Domain-Wide Delegation configuration.
 *
 * For each scope Open Admin needs, we attempt a token-exchange against
 * Google's OAuth servers. Three of Google's answers mean the operator never
 * added that specific scope in Admin Console → Security → API controls →
 * Domain-wide delegation (see tokenAnswerOf). Every other failure is about
 * something else (the key, the address, the network) and is never counted
 * as a missing scope.
 *
 * Run before — or any time after — a tenant is configured to catch missing
 * scopes upfront instead of finding out only when an end-user feature
 * silently fails.
 */

export interface ScopePreflightResult {
  scope: string;
  /** Short display name. */
  label: string;
  /** What this scope unlocks, so the operator knows what's at risk. */
  feature: string;
  authorized: boolean;
  /**
   * How the request ended. `authorized: false` alone does not mean Google
   * refused the permission: only the answer "refused" does.
   */
  answer: TokenAnswer;
  /** Verbatim error, from Google's auth server when it answered at all. */
  error: string | null;
}

export interface PreflightResult {
  adminEmail: string;
  serviceAccountEmail: string | null;
  serviceAccountClientId: string | null;
  /** The Google Cloud project the key belongs to, for links into its console. */
  projectId: string | null;
  /** The list this check was run against: the tenant's own. */
  permissionSet: PermissionSet;
  results: ScopePreflightResult[];
  /** The one cause behind the result, when there is one. */
  diagnosis: DiagnosisKind;
  /**
   * Set when the tenant's directory permission was refused but the other
   * set's was granted: Google has been given the other list, and the tenant
   * should be switched to match it.
   */
  suggestedSet: PermissionSet | null;
  /**
   * One read per Google API the authorised permissions reach, to catch an
   * API that is switched off in the key's project. Empty when only tokens
   * were checked.
   */
  apis: ApiProbe[];
  /** What Google says the admin address is; null when it wasn't asked or couldn't say. */
  adminRole: AdminRole | null;
  checkedAt: string;
}

/**
 * Every scope Open Admin asks Google for on a set, and no others. The set has
 * to be named: with "full" as the default, the Security Check once told
 * audits-only tenants that the permission they run on was not used.
 */
export function usedScopes(set: PermissionSet): string[] {
  return scopesForSet(set).map((s) => s.scope);
}

interface ServiceAccountCreds {
  client_email?: string;
  private_key?: string;
  client_id?: string;
  project_id?: string;
}

/**
 * Read and validate a tenant's key file.
 *
 * Fixed messages only: the raw error would name the path and, for a parse
 * failure, quote the file's first bytes — and this text goes to the browser.
 */
function readServiceAccount(tenant: Tenant): ServiceAccountCreds {
  let raw: string;
  try {
    raw = readFileSync(tenant.credentialsFile, "utf-8");
  } catch {
    throw new Error("Service account key file could not be read");
  }

  let creds: ServiceAccountCreds;
  try {
    creds = JSON.parse(raw);
  } catch {
    throw new Error("Service account key file is not valid JSON");
  }

  if (
    !creds ||
    typeof creds !== "object" ||
    typeof creds.client_email !== "string" ||
    typeof creds.private_key !== "string"
  ) {
    throw new Error(
      "Service account key file is not a service-account key (missing client_email or private_key)"
    );
  }
  return creds;
}

// Bound each token exchange. authorize() has no default timeout, so one
// stalled connection to Google's OAuth endpoint would otherwise hang the
// whole check (and the page waiting for it) forever.
const AUTHORIZE_TIMEOUT_MS = 15_000;

/**
 * Ask Google for a token for one scope, impersonating the tenant's admin.
 * Resolves if the scope is authorised for this service account; rejects with
 * Google's error otherwise. The token itself is discarded: nothing is read
 * or changed with it.
 */
async function mintToken(
  creds: ServiceAccountCreds,
  adminEmail: string,
  scope: string
): Promise<void> {
  const auth = new JWT({
    email: creds.client_email,
    key: creds.private_key,
    scopes: [scope],
    subject: adminEmail,
  });
  await withDeadline(
    auth.authorize(),
    AUTHORIZE_TIMEOUT_MS,
    `Token exchange timed out after ${AUTHORIZE_TIMEOUT_MS / 1000}s`
  );
}

/**
 * Broad access Open Admin never asks for. If the tenant's delegation entry
 * for this service account includes any of these, the key file is worth more
 * to a thief than it needs to be.
 */
const UNNEEDED_BROAD_SCOPES: ReadonlyArray<{
  scope: string;
  label: string;
  meaning: string;
}> = [
  {
    scope: "https://mail.google.com/",
    label: "Full Gmail access",
    meaning: "read, send and delete any user's mail",
  },
  {
    scope: "https://www.googleapis.com/auth/gmail.modify",
    label: "Gmail (read and change)",
    meaning: "read and change any user's mail",
  },
  {
    scope: "https://www.googleapis.com/auth/gmail.send",
    label: "Gmail (send)",
    meaning: "send mail as any user",
  },
  {
    scope: "https://www.googleapis.com/auth/admin.directory.rolemanagement",
    label: "Admin roles",
    meaning: "make any account an administrator",
  },
  {
    scope: "https://www.googleapis.com/auth/cloud-platform",
    label: "Google Cloud",
    meaning: "manage Google Cloud resources as any user",
  },
  {
    scope: "https://www.googleapis.com/auth/ediscovery",
    label: "Vault",
    meaning: "search and export retained mail and files",
  },
];

export interface OwnKeyProbe {
  scope: string;
  label: string;
  meaning: string;
  /** true: granted. false: Google refused it. null: the answer wasn't clear. */
  granted: boolean | null;
  /** Google's error when the answer wasn't a clean yes or no. */
  error: string | null;
}

export interface OwnKeyResult {
  serviceAccountEmail: string | null;
  serviceAccountClientId: string | null;
  probes: OwnKeyProbe[];
}

/**
 * Ask Google directly whether this tenant has authorised Open Admin's own
 * service account for broad access it never uses.
 *
 * The admin log only shows delegation changes from the last six months; this
 * is the one way to learn about an older, over-generous grant. It works by
 * asking for a token for each scope and discarding it. Nothing is read or
 * changed, but each request is a token grant Google records against this
 * service account, which is why the page runs it only on an explicit click.
 *
 * Only Google refusing the scope itself (tokenAnswerOf) counts as "not
 * granted". Any other failure (network, a revoked key, a wrong admin address)
 * is reported as unknown rather than as good news.
 */
export async function probeUnneededScopes(tenant: Tenant): Promise<OwnKeyResult> {
  if (!tenant.adminEmail) {
    throw new Error(
      "Tenant has no adminEmail configured — DWD impersonation needs a super admin to impersonate"
    );
  }
  if (!tenant.credentialsFile) {
    throw new Error("Tenant has no credentialsFile configured");
  }
  const creds = readServiceAccount(tenant);
  const used = new Set(REQUIRED_SCOPES.map((s) => s.scope));

  const probes = await Promise.all(
    UNNEEDED_BROAD_SCOPES.filter((s) => !used.has(s.scope)).map(
      async ({ scope, label, meaning }): Promise<OwnKeyProbe> => {
        try {
          await mintToken(creds, tenant.adminEmail, scope);
          return { scope, label, meaning, granted: true, error: null };
        } catch (e) {
          const message = e instanceof Error ? e.message : String(e);
          return tokenAnswerOf(e) === "refused"
            ? { scope, label, meaning, granted: false, error: null }
            : { scope, label, meaning, granted: null, error: message.slice(0, 300) };
        }
      }
    )
  );

  return {
    serviceAccountEmail: creds.client_email ?? null,
    serviceAccountClientId: creds.client_id ?? null,
    probes,
  };
}

export async function preflightTenantScopes(
  tenant: Tenant
): Promise<PreflightResult> {
  if (!tenant.adminEmail) {
    throw new Error(
      "Tenant has no adminEmail configured — DWD impersonation needs a super admin to impersonate"
    );
  }
  if (!tenant.credentialsFile) {
    throw new Error("Tenant has no credentialsFile configured");
  }

  const creds = readServiceAccount(tenant);
  const permissionSet = normalisePermissionSet(tenant.permissionSet);

  // Run scope checks in parallel — Google's OAuth endpoint handles the
  // concurrency fine and the operator gets results in one round-trip's
  // worth of wall time rather than N.
  const results = await Promise.all(
    scopesForSet(permissionSet).map(async ({ scope, label, feature }) => {
      try {
        await mintToken(creds, tenant.adminEmail, scope);
        return {
          scope,
          label,
          feature,
          authorized: true,
          answer: "granted",
          error: null,
        } satisfies ScopePreflightResult;
      } catch (e) {
        return {
          scope,
          label,
          feature,
          authorized: false,
          answer: tokenAnswerOf(e),
          error: e instanceof Error ? e.message : String(e),
        } satisfies ScopePreflightResult;
      }
    })
  );

  const diagnosis = diagnose(results);

  // The tenant says one list and Google may have been given the other. The
  // two differ in the directory permission, so when the tenant's own was
  // refused and the rest was not all refused for some other reason, ask for
  // the other one: a yes means "switch this tenant", which is a far better
  // answer than a red row.
  let suggestedSet: PermissionSet | null = null;
  const own = permissionSet === "audit" ? DIRECTORY_USER_READONLY_SCOPE : DIRECTORY_USER_SCOPE;
  const other = permissionSet === "audit" ? DIRECTORY_USER_SCOPE : DIRECTORY_USER_READONLY_SCOPE;
  const ownRefused = results.some((r) => r.scope === own && r.answer === "refused");
  if (ownRefused && (diagnosis === "missing" || diagnosis === "not-delegated")) {
    try {
      await mintToken(creds, tenant.adminEmail, other);
      suggestedSet = permissionSet === "audit" ? "full" : "audit";
    } catch {
      // Not granted either: the rows above already say what is missing.
    }
  }

  // As the setup guide reads it from the same file: the key's own word, or
  // the project in the service account's address.
  const projectId = projectIdOfKey(creds);
  return {
    adminEmail: tenant.adminEmail,
    serviceAccountEmail: creds.client_email ?? null,
    serviceAccountClientId: creds.client_id ?? null,
    projectId,
    permissionSet,
    results,
    diagnosis,
    suggestedSet,
    apis: [],
    adminRole: null,
    checkedAt: new Date().toISOString(),
  };
}

/**
 * The whole connection check: a token for every permission, then one small
 * read through each Google API those permissions reach.
 *
 * Tokens only prove that the Admin console lists the scopes. They are issued
 * just the same when the Gmail API is switched off in the key's project, or
 * when the "admin" address is an ordinary user, and both of those are
 * mistakes a first setup makes. The reads catch them here instead of on the
 * first real operation. They change nothing.
 */
export async function checkConnection(tenant: Tenant): Promise<PreflightResult> {
  const tokens = await preflightTenantScopes(tenant);
  const granted = new Set(tokens.results.filter((r) => r.authorized).map((r) => r.scope));
  if (granted.size === 0) return tokens;
  const probed = await probeEnabledApis(tenant, granted);
  return { ...tokens, apis: probed.apis, adminRole: probed.adminRole };
}

/**
 * The connection check as the routes run it: cached for a few seconds, shared
 * between callers, and written down.
 *
 * One check fans out a token exchange per scope (15 handshakes with Google's
 * OAuth endpoint, each with its own JWT client) and a read per API, so a few
 * reloads would multiply into dozens of outbound requests. The answer is kept
 * briefly and callers at the same moment share one check; `fresh` (every
 * "check again" button) always runs a real one.
 *
 * Every real check is also written down (connection-health.ts), so the
 * dashboard and the notice at the top of each page can say what the last one
 * found without asking Google again.
 *
 * Checks can overlap, and a slow one can end after a quick one that started
 * later: someone fixes the entry in Google and presses "check again" while
 * the dashboard's own check is still waiting on a slow answer. The one that
 * STARTED last knows best, so an earlier one never replaces what it found.
 * Counted, not timed: a check that failed because the server's clock was
 * wrong must not outrank the one made after it was put right.
 */
const PREFLIGHT_CACHE_TTL_MS = 10_000;
const preflightCache = new Map<string, { at: number; order: number; value: PreflightResult }>();
const preflightInFlight = new Map<string, Promise<PreflightResult>>();
let checksStarted = 0;

export interface CachedPreflight {
  result: PreflightResult;
  /** True when no token exchange was issued for this call — callers must not audit it as a DWD check. */
  cached: boolean;
}

// Keep the cache bounded: it is keyed by tenant id, so a long-lived server that
// sees tenants added and removed would otherwise retain an entry per tenant
// forever. Anything past its TTL is already unusable, so drop it on write.
function rememberPreflight(key: string, order: number, value: PreflightResult): void {
  const now = Date.now();
  for (const [k, entry] of preflightCache) {
    if (now - entry.at >= PREFLIGHT_CACHE_TTL_MS) preflightCache.delete(k);
  }
  const known = preflightCache.get(key);
  if (known && known.order > order) return;
  preflightCache.set(key, { at: now, order, value });
}

export async function preflightTenantScopesCached(
  tenant: Tenant,
  opts: { fresh?: boolean } = {}
): Promise<CachedPreflight> {
  // Keyed by what the check depends on, not only by tenant: pointing a
  // tenant at another key file or admin used to show the old key's result
  // until the cache ran out.
  const key = `${tenant.id}|${tenant.credentialsFile}|${tenant.adminEmail.toLowerCase()}|${normalisePermissionSet(tenant.permissionSet)}`;
  if (!opts.fresh) {
    const hit = preflightCache.get(key);
    if (hit && Date.now() - hit.at < PREFLIGHT_CACHE_TTL_MS) {
      return { result: hit.value, cached: true };
    }
    // A coalesced caller rides along on a probe someone else started, which
    // that caller already audits — report it as cached so one fan-out to
    // Google never shows up as several DWD checks in the log.
    const inFlight = preflightInFlight.get(key);
    if (inFlight) return { result: await inFlight, cached: true };
  }
  const order = ++checksStarted;
  const probe = checkConnection(tenant)
    .then(
      async (value) => {
        rememberPreflight(key, order, value);
        await recordConnectionHealth(tenant, { result: value }, order);
        return value;
      },
      async (e) => {
        // A check that could not even start (no key at that path, say) is a
        // finding too, and the one the dashboard most needs to show.
        await recordConnectionHealth(
          tenant,
          { error: e instanceof Error ? e.message : "The connection check failed" },
          order
        );
        throw e;
      }
    )
    .finally(() => {
      if (preflightInFlight.get(key) === probe) preflightInFlight.delete(key);
    });
  preflightInFlight.set(key, probe);
  return { result: await probe, cached: false };
}
