/**
 * What the Security Check says about Open Admin's own entry for domain-wide
 * delegation. The page tells the admin that a permission marked unused can be
 * removed without affecting anything, so marking one the tenant runs on is an
 * instruction to break it.
 */
import "./test-support/isolated-env";
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { NextRequest } from "next/server";
import { GET as delegation } from "@/app/api/admin/security-check/delegation/route";
import { createSessionToken, SESSION_COOKIE_NAME } from "./auth";
import { scopesForSet, type PermissionSet } from "./required-scopes";
import { delegationNeedsReview, type DelegatedClient } from "./security-check";
import { replaceTenantStore } from "./tenants-server";
import { installFakeGoogle, json, SERVICE_ACCOUNT_CLIENT_ID } from "./test-support/fake-google";

const fake = installFakeGoogle();
const AUTH = "https://www.googleapis.com/auth/";
let cookie = "";
before(async () => {
  cookie = `${SESSION_COOKIE_NAME}=${await createSessionToken()}`;
});

/** Our own client as the page gets it, when the admin authorised exactly `scopes` for it. */
async function ownEntry(set: PermissionSet, scopes: readonly string[]): Promise<DelegatedClient> {
  const tenant = { ...fake.tenant(), ...(set === "audit" ? { permissionSet: set } : {}) };
  await replaceTenantStore([tenant], tenant.id);
  fake.google.reset((call) =>
    json(
      call.url.searchParams.get("eventName") === "AUTHORIZE_API_CLIENT_ACCESS"
        ? {
            items: [
              {
                id: { time: new Date(Date.now() - 86_400_000).toISOString() },
                actor: { email: "admin@example.com" },
                events: [
                  {
                    type: "DOMAIN_SETTINGS",
                    name: "AUTHORIZE_API_CLIENT_ACCESS",
                    parameters: [
                      { name: "API_CLIENT_NAME", value: SERVICE_ACCOUNT_CLIENT_ID },
                      { name: "API_SCOPES", value: scopes.join(",") },
                    ],
                  },
                ],
              },
            ],
          }
        : {}
    )
  );
  const res = await delegation(
    new NextRequest("http://localhost:3000/api/admin/security-check/delegation", {
      headers: { origin: "http://localhost:3000", cookie, "x-tenant-id": tenant.id },
    })
  );
  assert.equal(res.status, 200);
  const own = (await res.json()).data.clients.find((c: DelegatedClient) => c.ownApp);
  assert.ok(own, "our own entry is in the list");
  return own;
}
const listOf = (set: PermissionSet) => scopesForSet(set).map((s) => s.scope);

describe("Open Admin's own delegation entry", () => {
  for (const set of ["full", "audit"] as const) {
    it(`has nothing to remove when it holds exactly what a tenant on "${set}" uses`, async () => {
      const own = await ownEntry(set, listOf(set));
      assert.deepEqual(own.unusedScopes, []);
      assert.equal(delegationNeedsReview(own), false);
    });
  }

  it("names what is really left over, for the permissions the tenant is set up with", async () => {
    // An audits-only tenant whose admin authorised the full list: the writing
    // permissions can go, the six it runs on can't.
    const own = await ownEntry("audit", [...listOf("audit"), `${AUTH}drive`, `${AUTH}admin.directory.user`]);
    assert.deepEqual(own.unusedScopes, [`${AUTH}admin.directory.user`, `${AUTH}drive`]);
    assert.equal(delegationNeedsReview(own), true);
  });
});
