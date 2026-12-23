/**
 * The scope checks, against the stand-in for Google's token endpoint.
 */
import assert from "node:assert/strict";
import { before, beforeEach, describe, it } from "node:test";
import {
  checkConnection,
  preflightTenantScopes,
  probeUnneededScopes,
  usedScopes,
} from "./preflight";
import type { Tenant } from "./tenant-types";
import {
  ADMIN,
  googleError,
  json,
  SERVICE_ACCOUNT_CLIENT_ID,
  installFakeGoogle,
  type Call,
} from "./test-support/fake-google";

const fake = installFakeGoogle();
const google = fake.google;
let tenant: Tenant;
before(() => {
  tenant = fake.tenant();
});
beforeEach(() => google.reset(() => undefined));

const GMAIL_FULL = "https://mail.google.com/";
const ROLES = "https://www.googleapis.com/auth/admin.directory.rolemanagement";
const GROUPS = "https://www.googleapis.com/auth/admin.directory.group";
const USER = "https://www.googleapis.com/auth/admin.directory.user";
const USER_READONLY = "https://www.googleapis.com/auth/admin.directory.user.readonly";

/** Google authorises exactly `granted`: every other scope is refused. */
function grantExactly(granted: Iterable<string>) {
  const allowed = new Set(granted);
  google.unauthorizedScopes = new Proxy(new Set<string>(), {
    get: (target, prop) =>
      prop === "has" ? (scope: string) => !allowed.has(scope) : Reflect.get(target, prop),
  });
}

describe("preflightTenantScopes", () => {
  it("reports every scope the app uses as authorised when the tenant granted them all", async () => {
    const result = await preflightTenantScopes(tenant);
    assert.equal(result.results.length, usedScopes().length);
    assert.ok(result.results.every((r) => r.authorized && r.error === null));
    assert.equal(result.adminEmail, ADMIN);
    assert.equal(result.serviceAccountClientId, SERVICE_ACCOUNT_CLIENT_ID);
  });

  it("asks for one scope at a time, as the admin", async () => {
    await preflightTenantScopes(tenant);
    assert.deepEqual(
      google.grants.map((g) => g.scopes).flat().sort(),
      usedScopes().sort()
    );
    assert.ok(google.grants.every((g) => g.subject === ADMIN && g.scopes.length === 1));
  });

  it("names the scope the tenant has not granted, with Google's reason", async () => {
    google.unauthorizedScopes.add(GROUPS);
    const result = await preflightTenantScopes(tenant);
    const missing = result.results.filter((r) => !r.authorized);
    assert.deepEqual(missing.map((r) => r.scope), [GROUPS]);
    assert.match(missing[0].error ?? "", /unauthorized_client/);
  });

  it("makes no Workspace API call, only token requests", async () => {
    await preflightTenantScopes(tenant);
    assert.equal(google.calls.length, 0);
  });

  it("sums the result up as one cause", async () => {
    assert.equal((await preflightTenantScopes(tenant)).diagnosis, "ok");

    google.unauthorizedScopes.add(GROUPS);
    assert.equal((await preflightTenantScopes(tenant)).diagnosis, "missing");

    grantExactly([]);
    assert.equal((await preflightTenantScopes(tenant)).diagnosis, "not-delegated");

    google.reset(() => undefined);
    google.tokenFailure = () =>
      json({ error: "invalid_grant", error_description: "Invalid email or User ID" }, 400);
    const typo = await preflightTenantScopes({ ...tenant, adminEmail: "admn@example.com" });
    assert.equal(typo.diagnosis, "admin-email");
    assert.equal(typo.adminEmail, "admn@example.com");
  });

  it("reads the key's project from its service account's address when the key doesn't say", async () => {
    // The stand-in's key has no project_id, as keys made by some tools don't.
    assert.equal((await preflightTenantScopes(tenant)).projectId, "test-project");
  });

  it("checks the audits-only list for an audits-only tenant, and nothing more", async () => {
    const result = await preflightTenantScopes({ ...tenant, permissionSet: "audit" });
    assert.equal(result.permissionSet, "audit");
    assert.deepEqual(result.results.map((r) => r.scope), usedScopes("audit"));
    assert.equal(result.results.length, 6);
    const asked = google.grants.flatMap((g) => g.scopes);
    assert.ok(asked.includes(USER_READONLY));
    assert.ok(!asked.includes(USER), "the read-and-write directory scope is never requested");
    assert.equal(result.diagnosis, "ok");
    assert.equal(result.suggestedSet, null);
  });

  it("notices that Google was given the other list, and says to switch", async () => {
    // The tenant says "everything"; the Admin console has the audits-only list.
    grantExactly(usedScopes("audit"));
    const full = await preflightTenantScopes(tenant);
    assert.equal(full.diagnosis, "missing");
    assert.equal(full.suggestedSet, "audit");

    // And the other way round.
    grantExactly(usedScopes("full"));
    const audit = await preflightTenantScopes({ ...tenant, permissionSet: "audit" });
    assert.equal(audit.diagnosis, "missing");
    assert.equal(audit.suggestedSet, "full");
  });

  it("suggests nothing when neither list was authorised, or the address is wrong", async () => {
    grantExactly([]);
    assert.equal((await preflightTenantScopes(tenant)).suggestedSet, null);

    google.reset(() => undefined);
    google.tokenFailure = () =>
      json({ error: "invalid_grant", error_description: "Invalid email or User ID" }, 400);
    assert.equal((await preflightTenantScopes(tenant)).suggestedSet, null);
  });

  it("suggests nothing when only an unrelated permission is missing", async () => {
    google.unauthorizedScopes.add(GROUPS);
    assert.equal((await preflightTenantScopes(tenant)).suggestedSet, null);
  });
});

describe("checkConnection", () => {
  /** A Google where every API is on and the admin is a super admin. */
  const healthy = (call: Call) => {
    const p = call.url.pathname;
    if (p.includes("/admin/directory/v1/users/")) return json({ isAdmin: true, isDelegatedAdmin: false });
    if (p.endsWith("/settings/autoForwarding")) return json({ enabled: false });
    if (p.endsWith("/drive/v3/about")) return json({ user: { emailAddress: ADMIN } });
    if (p.endsWith("/calendar/v3/users/me/calendarList")) return json({ items: [] });
    return undefined;
  };
  const off = (api: string) =>
    googleError(
      403,
      `${api} has not been used in project 123 before or it is disabled. Enable it by visiting the console then retry.`,
      "accessNotConfigured"
    );
  const state = (result: Awaited<ReturnType<typeof checkConnection>>, id: string) =>
    result.apis.find((a) => a.id === id)?.state;

  it("reads once through each API and finds them all on", async () => {
    google.reset(healthy);
    const result = await checkConnection({ ...tenant, id: "probe-ok" });
    assert.deepEqual(
      result.apis.map((a) => `${a.id}:${a.state}`).sort(),
      [
        "admin.googleapis.com:ok",
        "calendar-json.googleapis.com:ok",
        "drive.googleapis.com:ok",
        "gmail.googleapis.com:ok",
      ]
    );
    assert.equal(result.adminRole, "super");
    assert.equal(result.diagnosis, "ok");
  });

  it("changes nothing: every call it makes is a read", async () => {
    google.reset(healthy);
    await checkConnection(tenant);
    assert.ok(google.calls.length > 0);
    assert.ok(google.calls.every((c) => c.method === "GET"), "only GET requests");
    assert.ok(google.calls.every((c) => c.subject === ADMIN), "always as the admin");
  });

  it("names an API that is switched off in the key's project", async () => {
    google.reset((call) =>
      call.url.pathname.endsWith("/settings/autoForwarding") ? off("Gmail API") : healthy(call)
    );
    const result = await checkConnection(tenant);
    assert.equal(state(result, "gmail.googleapis.com"), "disabled");
    assert.equal(state(result, "drive.googleapis.com"), "ok");
    assert.equal(state(result, "admin.googleapis.com"), "ok");
  });

  it("tells a switched-off Admin SDK apart from an address that is not an admin", async () => {
    google.reset((call) =>
      call.url.pathname.includes("/admin/directory/v1/users/") ? off("Admin SDK API") : healthy(call)
    );
    const disabled = await checkConnection(tenant);
    assert.equal(state(disabled, "admin.googleapis.com"), "disabled");
    assert.equal(disabled.adminRole, null);

    google.reset((call) =>
      call.url.pathname.includes("/admin/directory/v1/users/")
        ? googleError(403, "Not Authorized to access this resource/api", "forbidden")
        : healthy(call)
    );
    const ordinary = await checkConnection(tenant);
    assert.equal(ordinary.adminRole, "none");
    assert.equal(state(ordinary, "admin.googleapis.com"), "ok");
  });

  it("recognises a delegated admin", async () => {
    google.reset((call) =>
      call.url.pathname.includes("/admin/directory/v1/users/")
        ? json({ isAdmin: false, isDelegatedAdmin: true })
        : healthy(call)
    );
    assert.equal((await checkConnection(tenant)).adminRole, "delegated");
  });

  it("does not call an API 'off' for a failure that says nothing of the kind", async () => {
    google.reset((call) =>
      call.url.pathname.endsWith("/drive/v3/about")
        ? googleError(400, "Bad Request", "badRequest")
        : healthy(call)
    );
    assert.equal(state(await checkConnection(tenant), "drive.googleapis.com"), "unknown");
  });

  it("reads nothing through an API whose permission was refused", async () => {
    google.reset(healthy);
    google.unauthorizedScopes.add("https://www.googleapis.com/auth/calendar");
    const result = await checkConnection(tenant);
    assert.equal(state(result, "calendar-json.googleapis.com"), undefined);
    assert.equal(google.callsTo("/calendarList").length, 0);
  });

  it("reads nothing at all when no permission was granted", async () => {
    google.reset(healthy);
    grantExactly([]);
    const result = await checkConnection(tenant);
    assert.deepEqual(result.apis, []);
    assert.equal(google.calls.length, 0);
  });

  it("uses only the audits-only permissions for an audits-only tenant", async () => {
    google.reset(healthy);
    // Google has the audits-only list and nothing else.
    grantExactly(usedScopes("audit"));
    const result = await checkConnection({ ...tenant, permissionSet: "audit" });
    assert.equal(result.diagnosis, "ok");
    assert.equal(result.adminRole, "super");
    assert.deepEqual(
      result.apis.map((a) => `${a.id}:${a.state}`).sort(),
      ["admin.googleapis.com:ok", "drive.googleapis.com:ok", "gmail.googleapis.com:ok"]
    );
    const directory = google.calls.find((c) => c.url.pathname.includes("/admin/directory/v1/users/"));
    assert.ok(directory?.scopes.includes(USER_READONLY));
    assert.ok(!directory?.scopes.includes(USER));
  });
});

describe("probeUnneededScopes", () => {
  /** A tenant that granted exactly what the app uses, plus `extra`. */
  const grantOnly = (...extra: string[]) => {
    const granted = new Set([...usedScopes(), ...extra]);
    google.unauthorizedScopes = new Proxy(new Set<string>(), {
      get: (target, prop) =>
        prop === "has" ? (scope: string) => !granted.has(scope) : Reflect.get(target, prop),
    });
  };

  it("finds nothing on a key that was granted only what the app uses", async () => {
    grantOnly();
    const result = await probeUnneededScopes(tenant);
    assert.ok(result.probes.length >= 5);
    assert.ok(result.probes.every((p) => p.granted === false && p.error === null));
    assert.equal(result.serviceAccountClientId, SERVICE_ACCOUNT_CLIENT_ID);
  });

  it("reports exactly the broad access the key was given and doesn't need", async () => {
    grantOnly(GMAIL_FULL, ROLES);
    const result = await probeUnneededScopes(tenant);
    assert.deepEqual(
      result.probes.filter((p) => p.granted === true).map((p) => p.scope).sort(),
      [GMAIL_FULL, ROLES].sort()
    );
    const gmail = result.probes.find((p) => p.scope === GMAIL_FULL);
    assert.match(gmail?.meaning ?? "", /read, send and delete/);
  });

  it("never tests a scope the app actually uses", async () => {
    grantOnly();
    const result = await probeUnneededScopes(tenant);
    const used = new Set(usedScopes());
    assert.ok(result.probes.every((p) => !used.has(p.scope)));
  });

  it("does not mistake a failure to ask for a 'no'", async () => {
    google.tokenFailure = () => json({ error: "invalid_grant", error_description: "Invalid email or User ID" }, 400);
    const result = await probeUnneededScopes(tenant);
    assert.ok(result.probes.every((p) => p.granted === null), "unknown, not 'not granted'");
    assert.match(result.probes[0].error ?? "", /invalid_grant/);
  });

  it("reads and changes nothing: only token requests are made", async () => {
    grantOnly(GMAIL_FULL);
    await probeUnneededScopes(tenant);
    assert.equal(google.calls.length, 0);
  });

  it("refuses a tenant with no admin to impersonate or no key", async () => {
    await assert.rejects(probeUnneededScopes({ ...tenant, adminEmail: "" }), /adminEmail/);
    await assert.rejects(probeUnneededScopes({ ...tenant, credentialsFile: "" }), /credentialsFile/);
    await assert.rejects(
      probeUnneededScopes({ ...tenant, credentialsFile: "/nonexistent/key.json" }),
      /could not be read/
    );
  });
});
