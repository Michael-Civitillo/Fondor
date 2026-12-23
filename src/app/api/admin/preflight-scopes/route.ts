import { NextRequest, NextResponse } from "next/server";
import { sessionRefusal } from "@/lib/route-guard";
import { tenantFromRequest } from "@/lib/gws";
import { preflightTenantScopesCached } from "@/lib/preflight";
import { describeDiagnosis } from "@/lib/connection-diagnosis";
import { audit } from "@/lib/audit";
import { actorFromRequest } from "@/lib/session";
import { errorStatusFor } from "@/lib/api-errors";

/**
 * GET /api/admin/preflight-scopes
 *
 * The connection check. Verifies that every OAuth scope the tenant is set up
 * with is authorised in its Domain-Wide Delegation config, by asking Google's
 * OAuth server for a token for each, and then that the APIs behind them
 * answer, with one small read as the tenant's admin through each (Directory,
 * Gmail, Drive, Calendar and licensing: at most five requests). The operator
 * can fix what it finds without having to run a real operation and watch it
 * fail.
 *
 * Nothing in Workspace is changed. On this server it writes two things: a
 * line in the audit log, and the result in connection-health.json, which the
 * dashboard and the page notices show afterwards.
 */
export async function GET(request: NextRequest) {
  const noSession = await sessionRefusal(request);
  if (noSession) return noSession;
  const actor = await actorFromRequest(request);
  let tenant = null;
  try {
    // A GET that asks Google for tokens and writes an audit line: it must say
    // which tenant it means rather than fall back to the active one, so a
    // request that wasn't made by this app's own pages (which always name
    // the tenant) does nothing.
    if (
      !request.headers.get("x-tenant-id") &&
      !request.nextUrl.searchParams.get("tenantId")
    ) {
      return NextResponse.json(
        { success: false, error: "Say which tenant to check: pass tenantId." },
        { status: 400 }
      );
    }
    // Resolve inside the try: a stale/deleted tenantId makes resolveTenant
    // throw, and we want that as this route's JSON error, not an unhandled 500.
    tenant = tenantFromRequest(request);
    if (!tenant) {
      return NextResponse.json(
        { success: false, error: "No tenant resolved — pass tenantId or activate one first" },
        { status: 400 }
      );
    }

    // `fresh=1` / `fresh=true` (every "check again" button) skips the short
    // per-tenant cache so the operator can confirm an Admin Console fix.
    const freshParam = request.nextUrl.searchParams.get("fresh");
    const fresh = freshParam === "1" || freshParam === "true";

    const { result, cached } = await preflightTenantScopesCached(tenant, {
      fresh,
    });
    // Only log when tokens were actually exchanged: auditing a cache hit would
    // claim a DWD check against Google that never happened.
    if (!cached) {
      // Refused by Google, and everything else that didn't end in a token (no
      // answer, a rejected key): the log keeps the two apart, since only the
      // first says anything about what is authorised.
      const refused = result.results.filter((r) => r.answer === "refused");
      const unclear = result.results.filter((r) => !r.authorized && r.answer !== "refused");
      const failing = refused.length + unclear.length;
      audit({
        action: "tenant.preflight_scopes",
        tenantId: tenant.id,
        tenantName: tenant.name,
        params: {
          scopeCount: result.results.length,
          failingScopes: failing,
          missingScopes: refused.map((r) => r.scope),
          unclearScopes: unclear.map((r) => r.scope),
          diagnosis: result.diagnosis,
        },
        outcome: failing > 0 ? "error" : "success",
        error:
          failing > 0
            ? describeDiagnosis(result.diagnosis, {
                total: result.results.length,
                missing: refused.length,
                unclear: unclear.length,
                adminEmail: result.adminEmail,
              }).title
            : undefined,
        actor,
      });
    }
    return NextResponse.json({ success: true, data: result });
  } catch (e) {
    const message = e instanceof Error ? e.message : "Preflight failed";
    audit({
      action: "tenant.preflight_scopes",
      tenantId: tenant?.id ?? null,
      tenantName: tenant?.name ?? null,
      params: {},
      outcome: "error",
      error: message,
      actor,
    });
    return NextResponse.json(
      { success: false, error: message },
      { status: errorStatusFor(e) }
    );
  }
}
