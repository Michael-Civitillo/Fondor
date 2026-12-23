/**
 * What the last connection check found, kept so the dashboard and the page
 * notices can show it without asking Google again.
 */
import { TEST_DATA_DIR } from "./test-support/isolated-env";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { before, beforeEach, describe, it } from "node:test";
import {
  connectionHealthPath,
  environmentCredentialsConfigured,
  readConnectionHealth,
  recordConnectionHealth,
} from "./connection-health";
import { preflightTenantScopesCached } from "./preflight";
import type { Tenant } from "./tenant-types";
import { ADMIN, installFakeGoogle, json } from "./test-support/fake-google";

const fake = installFakeGoogle();
const google = fake.google;
let tenant: Tenant;
before(() => {
  tenant = fake.tenant();
});
beforeEach(() => {
  google.reset(() => undefined);
  fs.rmSync(connectionHealthPath(), { force: true });
});

const GROUPS = "https://www.googleapis.com/auth/admin.directory.group";
const onDisk = () => JSON.parse(fs.readFileSync(connectionHealthPath(), "utf-8"));

describe("connection health", () => {
  it("lives in the data folder", () => {
    assert.equal(connectionHealthPath(), path.join(TEST_DATA_DIR, "connection-health.json"));
  });

  it("has nothing for a tenant that was never checked", () => {
    assert.equal(readConnectionHealth(tenant), null);
  });

  it("remembers what a check found", async () => {
    google.unauthorizedScopes.add(GROUPS);
    const { result, cached } = await preflightTenantScopesCached(tenant, { fresh: true });
    assert.equal(cached, false);
    const health = readConnectionHealth(tenant);
    assert.ok(health);
    assert.equal(health.diagnosis, "missing");
    assert.deepEqual(health.missing, [GROUPS]);
    assert.equal(health.granted.length, result.results.length - 1);
    assert.equal(health.adminEmail, ADMIN);
    assert.equal(health.checkedAt, result.checkedAt);
    assert.equal(health.permissionSet, "full");
    assert.equal(health.error, null);
  });

  it("stores no secret: no key material and no token", async () => {
    await preflightTenantScopesCached(tenant, { fresh: true });
    const text = fs.readFileSync(connectionHealthPath(), "utf-8");
    assert.doesNotMatch(text, /PRIVATE KEY|token-\d|private_key/);
  });

  it("does not offer a result from before the tenant was changed", async () => {
    await preflightTenantScopesCached(tenant, { fresh: true });
    assert.ok(readConnectionHealth(tenant));
    assert.equal(readConnectionHealth({ ...tenant, adminEmail: "other@example.com" }), null);
    assert.equal(readConnectionHealth({ ...tenant, credentialsFile: "/srv/other.json" }), null);
    assert.equal(readConnectionHealth({ ...tenant, permissionSet: "audit" }), null);
    // The address is compared as Google does, without regard to case.
    assert.ok(readConnectionHealth({ ...tenant, adminEmail: ADMIN.toUpperCase() }));
  });

  it("does not write a result that came from the short-lived cache twice", async () => {
    await preflightTenantScopesCached(tenant, { fresh: true });
    const first = onDisk();
    const again = await preflightTenantScopesCached(tenant);
    assert.equal(again.cached, true);
    assert.deepEqual(onDisk(), first);
  });

  it("records a check that could not run, with why", async () => {
    const broken = { ...tenant, id: "broken", credentialsFile: path.join(TEST_DATA_DIR, "gone.json") };
    await assert.rejects(preflightTenantScopesCached(broken, { fresh: true }), /could not be read/);
    const health = readConnectionHealth(broken);
    assert.equal(health?.diagnosis, "key-file");
    assert.match(health?.error ?? "", /could not be read/);
    assert.deepEqual(health?.granted, []);
  });

  it("records a wrong admin address as exactly that", async () => {
    google.tokenFailure = () =>
      json({ error: "invalid_grant", error_description: "Invalid email or User ID" }, 400);
    const typo = { ...tenant, id: "typo", adminEmail: "admn@example.com" };
    await preflightTenantScopesCached(typo, { fresh: true });
    assert.equal(readConnectionHealth(typo)?.diagnosis, "admin-email");
  });

  it("forgets tenants that no longer exist when it next writes", async () => {
    fs.writeFileSync(
      path.join(TEST_DATA_DIR, "tenants.json"),
      JSON.stringify({ activeTenantId: tenant.id, tenants: [tenant] })
    );
    const removed = { ...tenant, id: "removed" };
    await recordConnectionHealth(removed, { error: "The key file is missing" });
    assert.deepEqual(Object.keys(onDisk().tenants), ["removed"]);
    await preflightTenantScopesCached(tenant, { fresh: true });
    assert.deepEqual(Object.keys(onDisk().tenants), [tenant.id]);
  });

  it("ignores a damaged file instead of failing the page", () => {
    fs.writeFileSync(connectionHealthPath(), "{ not json");
    assert.equal(readConnectionHealth(tenant), null);
    fs.writeFileSync(connectionHealthPath(), JSON.stringify({ version: 1, tenants: { [tenant.id]: "junk" } }));
    assert.equal(readConnectionHealth(tenant), null);
  });

  it("never fails a check because the result could not be saved", async () => {
    fs.rmSync(connectionHealthPath(), { force: true });
    fs.mkdirSync(connectionHealthPath());
    const warn = console.warn;
    const warnings: string[] = [];
    console.warn = (message: string) => void warnings.push(message);
    try {
      const { result } = await preflightTenantScopesCached(tenant, { fresh: true });
      assert.equal(result.diagnosis, "ok");
      assert.equal(warnings.length, 1);
    } finally {
      console.warn = warn;
      fs.rmSync(connectionHealthPath(), { recursive: true, force: true });
    }
  });
});

describe("environmentCredentialsConfigured", () => {
  it("needs both the key path and the admin address", () => {
    const saved = {
      file: process.env.GOOGLE_WORKSPACE_CLI_CREDENTIALS_FILE,
      admin: process.env.GOOGLE_WORKSPACE_ADMIN_EMAIL,
    };
    try {
      delete process.env.GOOGLE_WORKSPACE_CLI_CREDENTIALS_FILE;
      delete process.env.GOOGLE_WORKSPACE_ADMIN_EMAIL;
      assert.equal(environmentCredentialsConfigured(), false);
      process.env.GOOGLE_WORKSPACE_CLI_CREDENTIALS_FILE = "/srv/key.json";
      assert.equal(environmentCredentialsConfigured(), false);
      process.env.GOOGLE_WORKSPACE_ADMIN_EMAIL = " ";
      assert.equal(environmentCredentialsConfigured(), false);
      process.env.GOOGLE_WORKSPACE_ADMIN_EMAIL = ADMIN;
      assert.equal(environmentCredentialsConfigured(), true);
    } finally {
      for (const [name, value] of [
        ["GOOGLE_WORKSPACE_CLI_CREDENTIALS_FILE", saved.file],
        ["GOOGLE_WORKSPACE_ADMIN_EMAIL", saved.admin],
      ] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });
});
