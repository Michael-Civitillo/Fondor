import { NextRequest, NextResponse } from "next/server";
import { sessionRefusal } from "@/lib/route-guard";
import { tenantFromRequest } from "@/lib/gws";
import { listDomains } from "@/lib/admin-sdk";
import { makeTxtLookup } from "@/lib/dns-txt";
import { checkAllDomains, type EmailAuthReport } from "@/lib/email-auth";
import { errorResponse } from "@/lib/api-errors";

/**
 * Security Check: do the tenant's domains publish SPF, DKIM and DMARC?
 *
 * GET /api/admin/security-check/email-auth
 *
 * Asks Google only which domains the tenant has verified; everything else is
 * public DNS, so this needs no permission beyond the domain listing the app
 * already does. Read-only, and writes nothing locally. Tenant-wide, so it is
 * one call beside the paged account scan.
 */

export async function GET(request: NextRequest) {
  const noSession = await sessionRefusal(request);
  if (noSession) return noSession;
  try {
    const tenant = tenantFromRequest(request);
    const domains = (await listDomains(tenant)).filter((d) => d.verified);
    const report: EmailAuthReport = {
      domains: await checkAllDomains(domains, makeTxtLookup(), request.signal),
    };
    return NextResponse.json(
      { success: true, data: report },
      { headers: { "cache-control": "no-store" } }
    );
  } catch (e) {
    return errorResponse(e, "Could not check email authentication");
  }
}
