/**
 * Saving a tenant, called the way the server calls the routes: a tenant is
 * only ever stored against a real key, and a mistake is named at the form.
 */
import { TEST_DATA_DIR } from "./test-support/isolated-env";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { before, describe, it } from "node:test";
import { NextRequest } from "next/server";
import { createSessionToken, SESSION_COOKIE_NAME } from "./auth";
import { POST as createTenant } from "@/app/api/tenants/route";
import { DELETE as deleteTenantRoute, PUT as updateTenantRoute } from "@/app/api/tenants/[id]/route";
import { POST as keyInfo } from "@/app/api/tenants/key-info/route";
import { POST as importConfig } from "@/app/api/config/import/route";
import { GET as connectionHealth } from "@/app/api/admin/connection-health/route";
import { CONFIG_BUNDLE_KIND, CONFIG_BUNDLE_VERSION } from "./app-config-types";
import { recordConnectionHealth } from "./connection-health";
import { getTenantById, getTenants } from "./tenants-server";
import { keyText, TEST_PEM } from "./test-support/test-key";

const BASE = "http://localhost:3000";

let cookie: string;
before(async () => {
  cookie = `${SESSION_COOKIE_NAME}=${await createSessionToken()}`;
  // A developer's own key must not change what "is AI configured" answers.
  delete process.env.GOOGLE_GENERATIVE_AI_API_KEY;
});

const request = (pathname: string, method: string, body?: unknown, signedIn = true) =>
  new NextRequest(`${BASE}${pathname}`, {
    method,
    headers: {
      origin: BASE,
      "content-type": "application/json",
      ...(signedIn ? { cookie } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

const post = (body: unknown) => createTenant(request("/api/tenants", "POST", body));
const put = (id: string, body: unknown) =>
  updateTenantRoute(request(`/api/tenants/${id}`, "PUT", body), {
    params: Promise.resolve({ id }),
  });
const remove = (id: string) =>
  deleteTenantRoute(request(`/api/tenants/${id}`, "DELETE"), { params: Promise.resolve({ id }) });
const storedKeys = () => {
  const dir = path.join(TEST_DATA_DIR, "credentials");
  return fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
};
const valid = { name: "Production", color: "blue", adminEmail: "admin@example.com" };

describe("POST /api/tenants", () => {
  it("needs a session", async () => {
    const res = await createTenant(request("/api/tenants", "POST", valid, false));
    assert.equal(res.status, 401);
  });

  it("refuses a tenant with no key, in words", async () => {
    const res = await post(valid);
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /key file is required/);
  });

  it("refuses a path that has no key at it, which it used to save", async () => {
    const res = await post({ ...valid, credentialsFile: path.join(TEST_DATA_DIR, "nope.json") });
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /no file at that path/);
    assert.equal(getTenants().length, 0);
  });

  it("refuses a file that is not a service account key, and keeps nothing", async () => {
    const res = await post({
      ...valid,
      keyFile: { name: "client_secret.json", content: JSON.stringify({ web: { client_id: "x" } }) },
    });
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /OAuth client file/);
    assert.deepEqual(storedKeys(), []);
    assert.equal(getTenants().length, 0);
  });

  it("checks the other fields before it writes the key, so a refusal leaves no file", async () => {
    const res = await post({
      ...valid,
      adminEmail: "not-an-address",
      keyFile: { name: "k.json", content: keyText() },
    });
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /full address/);
    assert.deepEqual(storedKeys(), []);
  });

  it("stores an uploaded key and says which service account it is", async () => {
    const res = await post({ ...valid, keyFile: { name: "k.json", content: keyText() } });
    assert.equal(res.status, 201);
    const data = await res.json();
    assert.deepEqual(data.key, {
      clientEmail: "open-admin@acme-admin-1234.iam.gserviceaccount.com",
      clientId: "100200300400500600700",
      projectId: "acme-admin-1234",
    });
    assert.equal(path.dirname(data.tenant.credentialsFile), path.join(TEST_DATA_DIR, "credentials"));
    assert.equal(fs.readFileSync(data.tenant.credentialsFile, "utf-8"), keyText());
    assert.equal(data.tenant.permissionSet, undefined, "the full set is the default and is not stored");
    assert.ok(!JSON.stringify(data).includes("PRIVATE KEY"), "the key is never sent back");
  });

  it("accepts a key already on the server, and leaves it where it is", async () => {
    const file = path.join(TEST_DATA_DIR, "on-server.json");
    fs.writeFileSync(file, keyText({ client_id: "7654321" }));
    const before = storedKeys();
    const res = await post({ ...valid, name: "Sandbox", credentialsFile: file, permissionSet: "audit" });
    assert.equal(res.status, 201);
    const data = await res.json();
    assert.equal(data.tenant.credentialsFile, file);
    assert.equal(data.tenant.permissionSet, "audit");
    assert.equal(data.key.clientId, "7654321");
    assert.deepEqual(storedKeys(), before);
  });

  it("refuses a key that is damaged, before the connection check trips over it", async () => {
    const lines = TEST_PEM.split("\n");
    // Whole at both ends, with a piece missing in between.
    const cut = [...lines.slice(0, 6), ...lines.slice(-2)].join("\n");
    // Whole to look at, and not a key any more.
    const scrambled = [lines[0], lines[1], ...[...lines.slice(2, -3)].reverse(), ...lines.slice(-3)].join("\n");
    const before = storedKeys();
    for (const private_key of [cut, scrambled]) {
      const res = await post({ ...valid, name: "Damaged", keyFile: { content: keyText({ private_key }) } });
      assert.equal(res.status, 400);
      assert.match((await res.json()).error, /key file is damaged/);
    }
    assert.deepEqual(storedKeys(), before);
  });

  it("refuses a permission set that isn't one", async () => {
    const res = await post({ ...valid, permissionSet: "everything", keyFile: { content: keyText() } });
    assert.equal(res.status, 400);
  });
});

describe("PUT /api/tenants/[id]", () => {
  const sandbox = () => {
    const tenant = getTenants().find((t) => t.name === "Sandbox");
    assert.ok(tenant);
    return tenant;
  };

  it("changes the permission set alone, leaving the key as it is", async () => {
    const { id, credentialsFile } = sandbox();
    const res = await put(id, { permissionSet: "full" });
    assert.equal(res.status, 200);
    assert.equal(getTenantById(id)?.permissionSet, undefined);
    assert.equal(getTenantById(id)?.credentialsFile, credentialsFile);
    await put(id, { permissionSet: "audit" });
    assert.equal(getTenantById(id)?.permissionSet, "audit");
  });

  it("does not re-check a key path that was sent back unchanged", async () => {
    const { id, credentialsFile } = sandbox();
    // The file could have been removed since; a rename must still save.
    fs.renameSync(credentialsFile, `${credentialsFile}.moved`);
    try {
      const res = await put(id, { name: "Sandbox", credentialsFile });
      assert.equal(res.status, 200);
    } finally {
      fs.renameSync(`${credentialsFile}.moved`, credentialsFile);
    }
  });

  it("refuses to point a tenant at a path with no key at it", async () => {
    const { id, credentialsFile } = sandbox();
    const res = await put(id, { credentialsFile: path.join(TEST_DATA_DIR, "typo.json") });
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /no file at that path/);
    assert.equal(getTenantById(id)?.credentialsFile, credentialsFile);
  });

  it("replaces the key with an uploaded one", async () => {
    const { id } = sandbox();
    const res = await put(id, { keyFile: { name: "new.json", content: keyText({ private_key_id: "rotated" }) } });
    assert.equal(res.status, 200);
    const stored = getTenantById(id)?.credentialsFile ?? "";
    assert.equal(path.dirname(stored), path.join(TEST_DATA_DIR, "credentials"));
    assert.match(fs.readFileSync(stored, "utf-8"), /rotated/);
  });

  it("deletes the copy it replaces, once no other tenant uses it", async () => {
    const upload = (mark: string) => ({ keyFile: { content: keyText({ private_key_id: mark }) } });
    const first = await (await post({ ...valid, name: "First", ...upload("shared") })).json();
    const second = await (await post({ ...valid, name: "Second", ...upload("shared") })).json();
    const shared: string = first.tenant.credentialsFile;
    assert.equal(second.tenant.credentialsFile, shared, "the same key is one file");
    assert.equal(first.tenant.keyUploaded, true);

    await put(first.tenant.id, upload("newer"));
    assert.ok(fs.existsSync(shared), "the second tenant still uses it");
    await put(second.tenant.id, upload("newest"));
    assert.ok(!fs.existsSync(shared), "nothing does any more");

    // And with the tenant itself.
    for (const { tenant } of [first, second]) {
      const file = getTenantById(tenant.id)?.credentialsFile ?? "";
      assert.ok(fs.existsSync(file));
      assert.equal((await remove(tenant.id)).status, 200);
      assert.ok(!fs.existsSync(file), "its key went with it");
    }
  });

  it("never deletes a key file somebody put on the server themselves", async () => {
    // One elsewhere, and one in the credentials folder under a name of the
    // operator's own, however much it looks like one of ours.
    const elsewhere = path.join(TEST_DATA_DIR, "operators.json");
    const inside = path.join(TEST_DATA_DIR, "credentials", "production.json");
    const lookalike = path.join(TEST_DATA_DIR, "credentials", "open-admin-0123456789abcdef.json");
    for (const [i, file] of [elsewhere, inside, lookalike].entries()) {
      fs.writeFileSync(file, keyText({ private_key_id: `operator-${i}` }));
      const { tenant } = await (await post({ ...valid, name: `Operator ${i}`, credentialsFile: file })).json();
      await put(tenant.id, { keyFile: { content: keyText({ private_key_id: `moved-${i}` }) } });
      assert.ok(fs.existsSync(file), `replaced: ${path.basename(file)}`);
      await put(tenant.id, { credentialsFile: file });
      assert.equal((await remove(tenant.id)).status, 200);
      assert.ok(fs.existsSync(file), `deleted: ${path.basename(file)}`);
      fs.rmSync(file);
    }
  });

  it("writes no key for a tenant that does not exist", async () => {
    const before = storedKeys();
    const res = await put("no-such-tenant", { keyFile: { content: keyText({ private_key_id: "orphan" }) } });
    assert.equal(res.status, 404);
    assert.deepEqual(storedKeys(), before);
  });
});

describe("POST /api/tenants/key-info", () => {
  const ask = (credentialsFile: unknown, signedIn = true) =>
    keyInfo(request("/api/tenants/key-info", "POST", { credentialsFile }, signedIn));

  it("needs a session", async () => {
    assert.equal((await ask(path.join(TEST_DATA_DIR, "on-server.json"), false)).status, 401);
  });

  it("says which service account a key on the server belongs to", async () => {
    const res = await ask(path.join(TEST_DATA_DIR, "on-server.json"));
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.key.clientId, "7654321");
    assert.ok(!JSON.stringify(data).includes("PRIVATE KEY"));
  });

  it("says nothing about what another file holds", async () => {
    const secret = path.join(TEST_DATA_DIR, "other.json");
    fs.writeFileSync(secret, JSON.stringify({ password: "hunter2-do-not-echo" }));
    const res = await ask(secret);
    assert.equal(res.status, 400);
    const text = JSON.stringify(await res.json());
    assert.ok(!text.includes("hunter2"), text);
    assert.match(text, /not a service account key/);
  });

  it("refuses a path that isn't one", async () => {
    for (const bad of ["", "key.json", "/etc/passwd", "//server/share/key.json", 42, null]) {
      assert.equal((await ask(bad)).status, 400, String(bad));
    }
  });
});

describe("GET /api/admin/connection-health", () => {
  const get = (tenantId?: string, signedIn = true) =>
    connectionHealth(
      new NextRequest(`${BASE}/api/admin/connection-health`, {
        headers: {
          origin: BASE,
          ...(signedIn ? { cookie } : {}),
          ...(tenantId ? { "x-tenant-id": tenantId } : {}),
        },
      })
    );

  it("needs a session", async () => {
    assert.equal((await get(undefined, false)).status, 401);
  });

  it("describes the tenant without asking Google anything", async () => {
    const tenant = getTenants().find((t) => t.name === "Sandbox");
    assert.ok(tenant);
    const res = await get(tenant.id);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      source: "tenant",
      tenantId: tenant.id,
      permissionSet: "audit",
      health: null,
      stale: false,
      ageMs: null,
      ai: false,
      firstScanDone: false,
    });
  });

  it("says when what it has is out of date, by the server's own clock", async () => {
    const tenant = getTenants().find((t) => t.name === "Sandbox");
    assert.ok(tenant);
    const record = (minutesAgo: number, order: number) =>
      recordConnectionHealth(
        tenant,
        {
          result: {
            adminEmail: tenant.adminEmail, serviceAccountEmail: null, serviceAccountClientId: null, projectId: null,
            permissionSet: "audit", results: [], diagnosis: "unreachable", suggestedSet: null, apis: [], adminRole: null,
            checkedAt: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
          },
        },
        order
      );
    await record(1, 1);
    let body = await (await get(tenant.id)).json();
    assert.deepEqual([body.health.diagnosis, body.stale], ["unreachable", false]);
    await record(10, 2);
    body = await (await get(tenant.id)).json();
    assert.deepEqual([body.health.diagnosis, body.stale], ["unreachable", true]);
    // And how old, so a browser with a wrong clock need not work it out.
    assert.ok(body.ageMs >= 600_000 && body.ageMs < 660_000, String(body.ageMs));
  });
});

describe("what is left of a tenant that is gone", () => {
  const recorded = () =>
    Object.keys(
      JSON.parse(fs.readFileSync(path.join(TEST_DATA_DIR, "connection-health.json"), "utf8")).tenants
    );

  it("nothing of its last connection check", async () => {
    const tenant = getTenants().find((t) => t.name === "Sandbox");
    assert.ok(tenant);
    assert.ok(recorded().includes(tenant.id));
    assert.equal((await remove(tenant.id)).status, 200);
    assert.ok(!recorded().includes(tenant.id));
  });

  it("but never a key another tenant reaches by another path", async () => {
    const upload = await post({
      ...valid,
      name: "Upload",
      keyFile: { name: "k.json", content: keyText({ private_key_id: "shared" }) },
    });
    assert.equal(upload.status, 201);
    const uploaded = (await upload.json()).tenant;
    const file: string = uploaded.credentialsFile;
    const link = path.join(TEST_DATA_DIR, "by-link");
    fs.symlinkSync(path.dirname(file), link);
    const linked = await post({
      ...valid,
      name: "By link",
      credentialsFile: path.join(link, path.basename(file)),
    });
    assert.equal(linked.status, 201);
    const other = (await linked.json()).tenant;
    assert.notEqual(other.credentialsFile, file);

    assert.equal((await remove(uploaded.id)).status, 200);
    assert.ok(fs.existsSync(file), "still used through the link");
    assert.equal((await remove(other.id)).status, 200);
    assert.ok(!fs.existsSync(file), "deleted with the last tenant that used it");
  });
});

describe("POST /api/config/import over tenants with uploaded keys", () => {
  const bundle = (tenants: unknown[]) => ({
    kind: CONFIG_BUNDLE_KIND, version: CONFIG_BUNDLE_VERSION, includesSecrets: true, confirm: "REPLACE",
    tenants: { activeTenantId: null, tenants }, app: {},
  });

  it("names the key files it leaves unused, and deletes none", async () => {
    for (const t of getTenants()) await remove(t.id);
    const made = await post({
      ...valid,
      keyFile: { name: "k.json", content: keyText({ private_key_id: "before" }) },
    });
    assert.equal(made.status, 201);
    const file: string = (await made.json()).tenant.credentialsFile;
    const res = await importConfig(request("/api/config/import", "POST", bundle([])));
    const body = await res.json();
    assert.equal(res.status, 200, body.error);
    assert.equal(getTenants().length, 0);
    assert.ok(fs.existsSync(file));
    const said = JSON.stringify(body);
    assert.ok(said.includes("still on the server") && said.includes(path.basename(file)), said);
  });
});
