import { NextRequest, NextResponse } from "next/server";
import { ownGate } from "@/lib/route-guard";
import { tenantFromRequest } from "@/lib/gws";
import { parseSnapshot } from "@/lib/security-check";
import { forgetFindings, readLastScan, saveLastScan } from "@/lib/security-history";
import { ValidationError } from "@/lib/validate";
import { errorResponse } from "@/lib/api-errors";
import { readCappedJson, BODY_TOO_LARGE } from "@/lib/request-body";
import { audit } from "@/lib/audit";
import { actorFromRequest } from "@/lib/session";

/**
 * Security Check: the previous finished scan, for "what's new since last time".
 *
 * GET  /api/admin/security-check/history   -> the last snapshot, or null
 * POST /api/admin/security-check/history   { completedAt, keys, covered }
 * POST /api/admin/security-check/history   { forget: keys }
 *
 * Purely local: nothing here talks to Google. The page reads the baseline
 * before a scan, stores the new one after a scan that finished, and takes
 * findings off it that it has put right.
 */
const MAX_BODY_BYTES = 24 * 1024 * 1024;
/** A fix puts right one finding at a time. */
const MAX_FORGET = 20;

export const GET = ownGate(async (request: NextRequest) => {
  try {
    const tenant = tenantFromRequest(request);
    return NextResponse.json(
      { success: true, data: readLastScan(tenant?.id ?? null) },
      { headers: { "cache-control": "no-store" } }
    );
  } catch (e) {
    return errorResponse(e, "Could not read the previous scan");
  }
});

export const POST = ownGate(async (request: NextRequest) => {
  const actor = await actorFromRequest(request);
  const body = await readCappedJson(request, MAX_BODY_BYTES);
  if (body === BODY_TOO_LARGE) {
    return NextResponse.json(
      { success: false, error: "Body too large" },
      { status: 413 }
    );
  }
  try {
    const tenant = tenantFromRequest(request, body);
    if (body.forget !== undefined) {
      const forget = body.forget;
      if (
        !Array.isArray(forget) ||
        forget.length === 0 ||
        forget.length > MAX_FORGET ||
        !forget.every((key) => typeof key === "string")
      ) {
        throw new ValidationError(`forget must list 1 to ${MAX_FORGET} findings`);
      }
      await forgetFindings(tenant?.id ?? null, forget);
      audit({
        action: "security_check.baseline",
        tenantId: tenant?.id ?? null,
        tenantName: tenant?.name ?? null,
        params: { forgotten: forget.map((key) => String(key).slice(0, 200)) },
        outcome: "success",
        actor,
      });
      return NextResponse.json({ success: true });
    }
    const snapshot = parseSnapshot(body);
    if (!snapshot) throw new ValidationError("That is not a scan snapshot");
    // The server stamps the time: a remembered scan is dated when it was
    // saved here, not when a browser clock says it finished.
    await saveLastScan(tenant?.id ?? null, {
      ...snapshot,
      completedAt: new Date().toISOString(),
    });
    // The baseline decides what the next scan calls "new": replacing it is a
    // change worth a line in the log.
    audit({
      action: "security_check.baseline",
      tenantId: tenant?.id ?? null,
      tenantName: tenant?.name ?? null,
      params: { findings: snapshot.keys.length, checksCovered: snapshot.covered?.length ?? null },
      outcome: "success",
      actor,
    });
    return NextResponse.json({ success: true });
  } catch (e) {
    return errorResponse(e, "Could not save the scan");
  }
});
