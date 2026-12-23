import type { NextRequest } from "next/server";
import { getTenants, resolveTenant } from "./tenants-server";
import type { Tenant } from "./tenant-types";
import { ValidationError } from "./validate";

/*
 * This file used to wrap Google's `gws` command-line tool. Every operation
 * has long since moved to Google's API client library (admin-sdk.ts), and the
 * last thing left here that ran the tool was a "is it installed?" probe for
 * the setup guide, which asked people to install something the app never
 * used. That probe is gone, and with it the only place the server started
 * another program. What remains is how a request says which tenant it means.
 */

/**
 * Resolve which tenant a request is targeting.
 *
 * Order of precedence:
 *   1. `x-tenant-id` request header
 *   2. `tenantId` query param
 *   3. `tenantId` field on the JSON body (already-parsed copy passed in by caller)
 *   4. persisted active tenant (legacy / bootstrap fallback)
 *
 * Throws if a tenantId is supplied but doesn't match a known tenant — we must
 * never silently fall back to "whatever's active" when the client thought it
 * was targeting something specific.
 */
export function tenantFromRequest(
  request: NextRequest,
  body?: Record<string, unknown> | null
): Tenant | null {
  const headerId = request.headers.get("x-tenant-id");
  const queryId = request.nextUrl.searchParams.get("tenantId");
  const bodyId =
    body && typeof body.tenantId === "string" ? body.tenantId : null;
  const id = headerId || queryId || bodyId || null;
  if (!id && request.method !== "GET" && request.method !== "HEAD") {
    // A mutation that names no tenant would run against whichever tenant was
    // activated last — global state any tab or operator can flip. With a
    // single tenant there is nothing to get wrong; with several, refuse.
    if (getTenants().length > 1) {
      throw new ValidationError(
        "Select a tenant first — this request did not say which tenant it targets."
      );
    }
  }
  return resolveTenant(id);
}
