import { NextRequest, NextResponse } from "next/server";
import { sessionRefusal } from "@/lib/route-guard";
import {
  getTenants,
  getTenantStoreSnapshot,
  addTenant,
  toPublicTenant,
} from "@/lib/tenants-server";
import { removeUnusedUploadedKey, withKeysLocked } from "@/lib/credential-files";
import { TENANT_COLORS, type TenantColor } from "@/lib/tenant-types";
import { isValidEmail } from "@/lib/validate";
import { readCappedJson, BODY_TOO_LARGE } from "@/lib/request-body";
import { audit, boundedParams } from "@/lib/audit";
import { actorFromRequest } from "@/lib/session";
import { errorStatusFor } from "@/lib/api-errors";
import { resolveKeyInput, namesAKey, TENANT_BODY_MAX_BYTES } from "@/lib/tenant-key-input";
import { normalisePermissionSet } from "@/lib/required-scopes";

// Small, apart from a key file sent along with the form.
const MAX_BODY_BYTES = TENANT_BODY_MAX_BYTES;

export async function GET(request: NextRequest) {
  const noSession = await sessionRefusal(request);
  if (noSession) return noSession;
  try {
    // One snapshot read: separate getters would read the store twice, and a
    // concurrent write between them could pair a fresh list with a stale
    // active id.
    const { tenants, activeTenantId } = getTenantStoreSnapshot();
    return NextResponse.json({
      tenants: tenants.map(toPublicTenant),
      activeTenantId,
    });
  } catch (error) {
    // A transient store read failure must come back as JSON — every consumer
    // does res.json() unconditionally and would otherwise choke on the
    // framework's HTML error page.
    const message = error instanceof Error ? error.message : "Unknown error";
    return NextResponse.json({ error: message }, { status: errorStatusFor(error) });
  }
}

export async function POST(req: NextRequest) {
  const noSession = await sessionRefusal(req);
  if (noSession) return noSession;
  const actor = await actorFromRequest(req);
  const body = await readCappedJson(req, MAX_BODY_BYTES);
  if (body === BODY_TOO_LARGE) {
    return NextResponse.json({ error: "Body too large" }, { status: 413 });
  }
  try {
    const { name, color, adminEmail, geminiApiKey, permissionSet } = body;

    if (!name || typeof name !== "string" || !name.trim()) {
      return NextResponse.json({ error: "A display name is required" }, { status: 400 });
    }
    // The name is copied into every audit entry made for this tenant, and the
    // config import already caps it at the same length.
    if (name.trim().length > 100) {
      return NextResponse.json(
        { error: "The display name must be at most 100 characters" },
        { status: 400 }
      );
    }
    if (!namesAKey(body)) {
      return NextResponse.json(
        { error: "A service account key file is required" },
        { status: 400 }
      );
    }
    if (!isValidEmail(adminEmail)) {
      return NextResponse.json(
        { error: "The admin email must be a full address, such as admin@yourdomain.com" },
        { status: 400 }
      );
    }
    if (color && !TENANT_COLORS.includes(color as TenantColor)) {
      return NextResponse.json({ error: "That colour is not one of the choices" }, { status: 400 });
    }
    if (permissionSet !== undefined && permissionSet !== "full" && permissionSet !== "audit") {
      return NextResponse.json(
        { error: "The permission set must be \"full\" or \"audit\"" },
        { status: 400 }
      );
    }
    if (
      geminiApiKey !== undefined &&
      geminiApiKey !== "" &&
      (typeof geminiApiKey !== "string" || geminiApiKey.length > 200)
    ) {
      return NextResponse.json(
        { error: "The Gemini API key must be under 200 characters" },
        { status: 400 }
      );
    }

    // Last, once nothing else can refuse the request: an uploaded key is
    // written to disk here.
    const { key, tenant } = await withKeysLocked(async () => {
      const key = await resolveKeyInput(body);
      try {
        const tenant = await addTenant({
          name: name.trim(),
          color: (color as TenantColor) || "blue",
          credentialsFile: key.path,
          adminEmail: (adminEmail as string).toLowerCase(),
          geminiApiKey: geminiApiKey || undefined,
          // Stored only when it isn't the default, so tenants.json stays as it
          // was for everyone on the full set.
          ...(normalisePermissionSet(permissionSet) === "audit"
            ? { permissionSet: "audit" as const }
            : {}),
        });
        return { key, tenant };
      } catch (e) {
        // The tenant could not be saved: no key stays behind for it.
        if (key.uploaded) removeUnusedUploadedKey(key.path, getTenants());
        throw e;
      }
    });

    // A new tenant points every later Workspace operation at another domain
    // and another service-account key, so the log has to name who added it.
    audit({
      action: "tenant.create",
      tenantId: tenant.id,
      tenantName: tenant.name,
      params: {
        id: tenant.id,
        name: tenant.name,
        adminEmail: tenant.adminEmail,
        credentialsFile: tenant.credentialsFile,
        keyUploaded: key.uploaded,
        serviceAccount: key.facts.clientEmail,
        permissionSet: tenant.permissionSet ?? "full",
      },
      outcome: "success",
      actor,
    });

    return NextResponse.json(
      { tenant: toPublicTenant(tenant), key: key.facts },
      { status: 201 }
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    audit({
      action: "tenant.create",
      tenantId: null,
      tenantName: null,
      // Hand-picked identifiers rather than the whole body: the payload also
      // carries a Gemini API key, which must never reach the log even though
      // audit() redacts that key name.
      params: boundedParams({
        name: body.name,
        adminEmail: body.adminEmail,
        credentialsFile: body.credentialsFile,
      }),
      outcome: "error",
      error: message,
      actor,
    });
    const status = errorStatusFor(error);
    return NextResponse.json({ error: message }, { status });
  }
}
