/**
 * Backing up and restoring the configuration: a restore puts every tenant's
 * own key in place and touches nobody else's, and one that fails changes
 * nothing.
 */
import { TEST_DATA_DIR } from "./test-support/isolated-env";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { before, beforeEach, describe, it, mock } from "node:test";
import { NextRequest } from "next/server";
import { POST as exportConfig } from "@/app/api/config/export/route";
import { POST as importConfig } from "@/app/api/config/import/route";
import { createSessionToken, SESSION_COOKIE_NAME } from "./auth";
import { CONFIG_BUNDLE_KIND, CONFIG_BUNDLE_VERSION } from "./app-config-types";
import { readJsonObjectFile } from "./json-store";
import { deleteSsoConfig, readSsoConfig, saveSsoConfig, SSO_CONFIG_PATH } from "./sso-server";
import { getTenants, getTenantStoreSnapshot, replaceTenantStore, toPublicTenant } from "./tenants-server";
import type { Tenant } from "./tenant-types";
import { keyText } from "./test-support/test-key";

const BASE = "http://localhost:3000";
const CREDENTIALS = path.join(TEST_DATA_DIR, "credentials");
const TENANTS = path.join(TEST_DATA_DIR, "tenants.json");
const keyOf = (name: string) => keyText({ private_key_id: name, client_email: `${name}@p.iam.gserviceaccount.com` });
const whoseKey = (file: string) => JSON.parse(fs.readFileSync(file, "utf-8")).private_key_id;

let cookie: string;
before(async () => {
  cookie = `${SESSION_COOKIE_NAME}=${await createSessionToken()}`;
});
beforeEach(async () => {
  await replaceTenantStore([], null);
  await deleteSsoConfig();
  fs.rmSync(CREDENTIALS, { recursive: true, force: true });
  fs.mkdirSync(CREDENTIALS, { recursive: true });
});

const post = (handler: (r: NextRequest) => Promise<Response>, body: unknown) =>
  handler(
    new NextRequest(`${BASE}/api/config`, {
      method: "POST",
      headers: { origin: BASE, cookie, "content-type": "application/json" },
      body: JSON.stringify(body),
    })
  );
const tenant = (name: string, credentialsFile: string): Tenant => ({
  id: name.toLowerCase(), name, color: "blue", adminEmail: `admin@${name.toLowerCase()}.example`, credentialsFile,
});
const bundle = (tenants: Tenant[], credentialFiles: Record<string, string>, app: object = {}) => ({
  kind: CONFIG_BUNDLE_KIND, version: CONFIG_BUNDLE_VERSION, includesSecrets: true, confirm: "REPLACE",
  tenants: { activeTenantId: null, tenants }, app, credentialFiles,
});
const restore = async (b: unknown) => {
  const res = await post(importConfig, b);
  return { status: res.status, body: await res.json() };
};
const SSO = {
  provider: "okta", issuer: "https://example.okta.com", clientId: "c", clientSecret: "s",
  redirectUri: `${BASE}/api/auth/oidc/callback`, enabled: false, allowedDomains: ["example.com"],
};

describe("restoring", () => {
  it("gives every tenant its own key when two key files share a name", async () => {
    const inside = path.join(CREDENTIALS, "sa.json");
    const b = bundle([tenant("Globex", "/keys/sa.json"), tenant("Acme", inside)], {
      "/keys/sa.json": keyOf("globex"), [inside]: keyOf("acme"),
    });
    for (const time of ["first", "again"]) {
      const { status, body } = await restore(b);
      assert.equal(status, 200, body.error);
      assert.deepEqual(getTenants().map((t) => whoseKey(t.credentialsFile)), ["globex", "acme"], time);
    }
    assert.equal(fs.readdirSync(CREDENTIALS).length, 2, "and no more copies the second time");
  });

  it("leaves a key alone that another tenant's file of the same name holds", async () => {
    const file = path.join(CREDENTIALS, "sa.json");
    fs.writeFileSync(file, keyOf("production"));
    const { body } = await restore(bundle([tenant("Staging", file)], { [file]: keyOf("staging") }));
    assert.equal(whoseKey(file), "production");
    assert.equal(whoseKey(getTenants()[0].credentialsFile), "staging");
    assert.match(JSON.stringify(body.notes), /was left as it is/);
  });

  it("changes nothing when it fails after the tenants were written", async () => {
    const file = path.join(CREDENTIALS, "sa.json");
    fs.writeFileSync(file, keyOf("production"));
    // One entry that is kept for repair, and must survive as well.
    fs.writeFileSync(TENANTS, JSON.stringify({ activeTenantId: "production", tenants: [tenant("Production", file), { id: "half" }] }));
    const before = JSON.parse(fs.readFileSync(TENANTS, "utf-8"));
    // Single sign-on can't be written: its place is taken by a folder.
    fs.rmSync(SSO_CONFIG_PATH, { force: true });
    fs.mkdirSync(path.join(SSO_CONFIG_PATH, "x"), { recursive: true });
    mock.method(console, "error", () => {});
    try {
      const { status } = await restore(
        bundle([tenant("Staging", file), tenant("Other", "/keys/other.json")], { [file]: keyOf("staging"), "/keys/other.json": keyOf("other") }, { sso: SSO })
      );
      assert.equal(status, 500);
    } finally {
      mock.restoreAll();
      fs.rmSync(SSO_CONFIG_PATH, { recursive: true, force: true });
    }
    assert.deepEqual(JSON.parse(fs.readFileSync(TENANTS, "utf-8")), before);
    assert.deepEqual(fs.readdirSync(CREDENTIALS), ["sa.json"], "the bundle's keys are gone again");
    assert.equal(whoseKey(file), "production");
  });

  it("says single sign-on was restored only when it was", async () => {
    const without = { ...SSO, clientSecret: undefined };
    const first = await restore(bundle([], {}, { sso: SSO }));
    assert.equal(first.body.imported.sso, true);
    const { body } = await restore(bundle([], {}, { sso: { ...without, clientId: "another" } }));
    assert.equal(body.imported.sso, false);
    assert.match(JSON.stringify(body.warnings), /were not restored and the existing configuration was kept/);
    assert.equal(readSsoConfig()?.clientId, "c");
  });
});

describe("backing up with secrets", () => {
  it("names the tenants whose key it could not include", async () => {
    const file = path.join(CREDENTIALS, "acme.json");
    fs.writeFileSync(file, keyOf("acme"));
    await replaceTenantStore([tenant("Acme", file), tenant("Gone", path.join(CREDENTIALS, "gone.json"))], null);
    const made = await (await post(exportConfig, { confirm: "EXPORT SECRETS" })).json();
    assert.deepEqual(Object.keys(made.credentialFiles), [file]);
    assert.deepEqual(made.tenantsWithoutKey, ["Gone"]);
    await replaceTenantStore([tenant("Acme", file)], null);
    const whole = await (await post(exportConfig, { confirm: "EXPORT SECRETS" })).json();
    assert.equal(whole.tenantsWithoutKey, undefined);
  });
});

describe("a data folder that was moved", () => {
  it("takes its uploaded keys along, and nobody else's key files", async () => {
    const name = "open-admin-0123456789abcdef.json";
    fs.writeFileSync(path.join(CREDENTIALS, name), keyOf("acme"));
    fs.writeFileSync(path.join(CREDENTIALS, "sa.json"), keyOf("other"));
    await replaceTenantStore(
      [tenant("Acme", `/old/place/credentials/${name}`), tenant("Windows", `D:\\Open Admin\\credentials\\${name}`), tenant("Mounted", "/mnt/keys/sa.json")],
      null
    );
    const [acme, windows, mounted] = getTenants();
    assert.equal(acme.credentialsFile, path.join(CREDENTIALS, name));
    assert.equal(windows.credentialsFile, path.join(CREDENTIALS, name));
    assert.equal(toPublicTenant(acme).keyUploaded, true);
    assert.equal(mounted.credentialsFile, "/mnt/keys/sa.json", "a name anybody could have chosen says nothing");
  });

  it("takes along keys that came from a backup, which keep the names they had", async () => {
    const { status } = await restore(bundle([tenant("Acme", "/home/admin/acme-workspace.json")], {
      "/home/admin/acme-workspace.json": keyOf("acme"),
    }));
    assert.equal(status, 200);
    const [{ credentialsFile }] = getTenants();
    assert.equal(credentialsFile, path.join(CREDENTIALS, "acme-workspace.json"));
    await replaceTenantStore(
      [
        tenant("Stick", "E:\\data\\Credentials\\acme-workspace.json"),
        tenant("Copy", "/root/app/1.0.0-abcdef012345/credentials/acme-workspace.json"),
        tenant("Gone", "/old/credentials/never-there.json"),
      ],
      null
    );
    assert.deepEqual(getTenants().map((t) => t.credentialsFile), [
      credentialsFile,
      credentialsFile,
      "/old/credentials/never-there.json",
    ]);
  });
});

describe("a settings file edited by hand", () => {
  it("may start with the mark some Windows editors add", async () => {
    fs.writeFileSync(TENANTS, "\uFEFF" + JSON.stringify({ activeTenantId: "acme", tenants: [tenant("Acme", "/k.json")] }));
    assert.equal(getTenantStoreSnapshot().tenants.length, 1);
  });

  it("is set aside aloud when it can't be read", () => {
    const file = path.join(TEST_DATA_DIR, "broken.json");
    fs.writeFileSync(file, '{"tenants": [');
    const said = mock.method(console, "error", () => {});
    try {
      assert.equal(readJsonObjectFile(file), null);
      const text = String(said.mock.calls[0]?.arguments[0]);
      assert.match(text, /is not valid JSON/);
      // Not with the parser's own words, which quote what is in the file.
      const secret = path.join(TEST_DATA_DIR, "broken-secret.json");
      fs.writeFileSync(secret, '{"clientSecret": GOCSPX-S3cret}');
      assert.equal(readJsonObjectFile(secret), null);
      assert.doesNotMatch(said.mock.calls.map((c) => c.arguments.join(" ")).join("\n"), /GOCSPX|S3c/);
      const kept = /kept as (\S+):/.exec(text)?.[1];
      assert.ok(kept && fs.readFileSync(kept, "utf-8") === '{"tenants": [');
    } finally {
      mock.restoreAll();
    }
  });

  it("keeps working for single sign-on too", async () => {
    await saveSsoConfig(SSO);
    fs.writeFileSync(SSO_CONFIG_PATH, "\uFEFF" + fs.readFileSync(SSO_CONFIG_PATH, "utf-8"));
    assert.equal(readSsoConfig()?.clientId, "c");
  });
});
