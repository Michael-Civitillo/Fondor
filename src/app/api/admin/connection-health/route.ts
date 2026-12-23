import { NextRequest, NextResponse } from "next/server";
import { sessionRefusal } from "@/lib/route-guard";
import { tenantFromRequest } from "@/lib/gws";
import {
  environmentCredentialsConfigured,
  healthIsStale,
  readConnectionHealth,
  type ConnectionSource,
} from "@/lib/connection-health";
import { normalisePermissionSet } from "@/lib/required-scopes";
import { historyPath } from "@/lib/security-history";
import { existsSync } from "node:fs";
import { errorStatusFor } from "@/lib/api-errors";

/**
 * GET /api/admin/connection-health
 *
 * What is known about this tenant's connection to Google without asking
 * Google anything: the result of the last connection check that ran, whether
 * there is anything to connect with at all, and whether the AI features have
 * a key. The dashboard's status and the notice at the top of each page are
 * drawn from it, so it has to be cheap enough to ask for on every page: it
 * reads one small file, cached in memory.
 *
 * It never starts a check. That is /api/admin/preflight-scopes, which costs
 * a round of token requests and is written to the audit log.
 */
export async function GET(request: NextRequest) {
  const noSession = await sessionRefusal(request);
  if (noSession) return noSession;
  try {
    const tenant = tenantFromRequest(request);
    const source: ConnectionSource = tenant
      ? "tenant"
      : environmentCredentialsConfigured()
        ? "environment"
        : "none";
    const health = tenant ? readConnectionHealth(tenant) : null;
    return NextResponse.json(
      {
        source,
        tenantId: tenant?.id ?? null,
        permissionSet: normalisePermissionSet(tenant?.permissionSet),
        health,
        // Old enough that the dashboard should run a new check, and that a
        // fault of the moment (no connection, say) should no longer be shown.
        stale: health ? healthIsStale(health) : false,
        // How old it is by this server's clock, which wrote the time on it.
        // The browser's own clock can be hours out.
        ageMs: health ? Math.max(0, Date.now() - Date.parse(health.checkedAt)) || 0 : null,
        // Whether a Gemini key exists, never the key.
        ai: Boolean(tenant?.geminiApiKey || process.env.GOOGLE_GENERATIVE_AI_API_KEY),
        // Whether any Security Check has ever finished on this install: the
        // dashboard suggests one until then. Only that the file exists; it
        // can be large, and nothing here needs what is in it.
        firstScanDone: existsSync(historyPath()),
      },
      { headers: { "cache-control": "no-store" } }
    );
  } catch (e) {
    const message = e instanceof Error ? e.message : "Could not read the connection status";
    return NextResponse.json({ error: message }, { status: errorStatusFor(e) });
  }
}
