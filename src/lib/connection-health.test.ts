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
  healthIsStale,
  readConnectionHealth,
  recordConnectionHealth,
  type ConnectionHealth,
} from "./connection-health";
import { checkFacts, PAGE_NEEDS, pageVerdict } from "./page-permissions";
import { preflightTenantScopesCached } from "./preflight";
import type { Tenant } from "./tenant-types";
import { replaceTenantStore } from "./tenants-server";
import { ADMIN, installFakeGoogle, json } from "./test-support/fake-google";
import { keyText } from "./test-support/test-key";

const fake = installFakeGoogle();
const google = fake.google;
let tenant: Tenant;

/** What lies between the app and Google in a test: answer a request here, or let it through. */
type Network = (url: string, init: RequestInit) => Promise<Response> | undefined;
let network: Network = () => undefined;
let toGoogle: typeof fetch;

before(() => {
  tenant = fake.tenant();
  // Put in place before the first request: the HTTP client keeps the fetch it
  // finds then.
  const w = (globalThis as unknown as { window: { fetch: typeof fetch } }).window;
  toGoogle = w.fetch;
  w.fetch = ((input: RequestInfo | URL, init: RequestInit = {}) =>
    network(String(input), init) ?? toGoogle(input, init)) as typeof fetch;
});
beforeEach(async () => {
  network = () => undefined;
  google.reset(() => undefined);
  fs.rmSync(connectionHealthPath(), { force: true });
  // A result is kept only for a tenant that is there to have one.
  await replaceTenantStore([tenant], tenant.id);
});

const AUTH = "https://www.googleapis.com/auth/";
const GROUPS = `${AUTH}admin.directory.group`;
const DRIVE = `${AUTH}drive`;

/** The scopes a token request asks for, from the claims it is signed with. */
const scopesAsked = (init: RequestInit): string[] => {
  const assertion = new URLSearchParams(String(init.body)).get("assertion") ?? "";
  const claims = JSON.parse(Buffer.from(assertion.split(".")[1] ?? "", "base64url").toString("utf-8"));
  return String(claims.scope ?? "").split(" ");
};

/** A connection that fails for the requests about one permission. */
const losing =
  (scope: string, code: string): Network =>
  (url, init) =>
    url.includes("/token") && scopesAsked(init).join() === scope
      ? Promise.reject(Object.assign(new Error(`connect ${code}`), { code }))
      : undefined;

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
    await replaceTenantStore([broken], broken.id);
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
    await replaceTenantStore([typo], typo.id);
    await preflightTenantScopesCached(typo, { fresh: true });
    assert.equal(readConnectionHealth(typo)?.diagnosis, "admin-email");
  });

  it("does not turn one dropped connection into a refused permission", async () => {
    // Everything is authorised; the request about Drive gets lost.
    network = losing(DRIVE, "ETIMEDOUT");
    const { result } = await preflightTenantScopesCached(tenant, { fresh: true });
    assert.equal(result.diagnosis, "incomplete");
    const health = readConnectionHealth(tenant);
    assert.ok(health);
    assert.deepEqual(health.missing, [], "nothing was refused");
    assert.deepEqual(health.unclear, [DRIVE]);
    // So no page may say it was, and Drive Transfer least of all.
    for (const page of Object.keys(PAGE_NEEDS)) {
      assert.equal(pageVerdict(page, "full", checkFacts(health)), null, page);
    }
  });

  it("keeps a refusal and a dropped connection apart in one result", async () => {
    google.unauthorizedScopes.add(GROUPS);
    network = losing(DRIVE, "ECONNRESET");
    await preflightTenantScopesCached(tenant, { fresh: true });
    const health = readConnectionHealth(tenant);
    assert.equal(health?.diagnosis, "missing");
    assert.deepEqual(health?.missing, [GROUPS]);
    assert.deepEqual(health?.unclear, [DRIVE]);
  });

  it("blames no permission when the connection as a whole failed", async () => {
    network = () =>
      Promise.reject(Object.assign(new Error("connect ENETUNREACH"), { code: "ENETUNREACH" }));
    await preflightTenantScopesCached(tenant, { fresh: true });
    const health = readConnectionHealth(tenant);
    assert.equal(health?.diagnosis, "unreachable");
    assert.deepEqual(health?.missing, []);
    assert.equal(checkFacts(health), null, "it says nothing about single permissions");
    for (const page of Object.keys(PAGE_NEEDS)) {
      assert.equal(pageVerdict(page, "full", checkFacts(health)), null, page);
    }
  });

  it("is not overwritten by an older check that took longer", async () => {
    // The dashboard's own check starts while a permission is still missing,
    // and one of its requests is slow.
    google.unauthorizedScopes.add(GROUPS);
    let letGo = () => {};
    const slow = new Promise<void>((resolve) => (letGo = resolve));
    let held = 0;
    network = (url, init) => {
      if (held > 0 || !url.includes("/token") || scopesAsked(init).join() !== DRIVE) return undefined;
      held++;
      return slow.then(() => toGoogle(url, init));
    };
    const older = preflightTenantScopesCached(tenant, { fresh: true });
    for (let i = 0; i < 500 && held === 0; i++) await new Promise((r) => setImmediate(r));
    assert.equal(held, 1, "the older check is waiting");

    // Meanwhile the admin adds it in Google and checks again.
    google.unauthorizedScopes.clear();
    const newer = await preflightTenantScopesCached(tenant, { fresh: true });
    assert.equal(newer.result.diagnosis, "ok");
    assert.equal(readConnectionHealth(tenant)?.diagnosis, "ok");

    letGo();
    assert.equal((await older).result.diagnosis, "missing", "its own caller is told what it found");
    assert.equal(readConnectionHealth(tenant)?.diagnosis, "ok", "the newer result stands");
    const cached = await preflightTenantScopesCached(tenant);
    assert.equal(cached.cached, true);
    assert.equal(cached.result.diagnosis, "ok", "and is what the next caller gets");
  });

  it("keeps the newer result even when the server's clock was put back in between", async () => {
    const at = (checkedAt: string, diagnosis: "clock" | "ok") => ({
      result: {
        ...({} as Awaited<ReturnType<typeof preflightTenantScopesCached>>["result"]),
        adminEmail: ADMIN, serviceAccountEmail: null, serviceAccountClientId: null, projectId: null,
        permissionSet: "full" as const, results: [], diagnosis, suggestedSet: null, apis: [], adminRole: null, checkedAt,
      },
    });
    const ahead = { ...tenant, id: "ahead" };
    await replaceTenantStore([ahead], ahead.id);
    // A check made while the clock ran two days ahead, then one after it was
    // set right. Going by the time on them, the first would look newer.
    await recordConnectionHealth(ahead, at("2026-12-25T10:00:00.000Z", "clock"), 1);
    await recordConnectionHealth(ahead, at("2026-12-23T10:00:00.000Z", "ok"), 2);
    assert.equal(readConnectionHealth(ahead)?.diagnosis, "ok");
    await recordConnectionHealth(ahead, at("2026-12-25T10:00:00.000Z", "clock"), 1);
    assert.equal(readConnectionHealth(ahead)?.diagnosis, "ok");
  });

  it("keeps nothing about a tenant that was edited or removed while the check ran", async () => {
    await preflightTenantScopesCached(tenant, { fresh: true });
    const before = onDisk();
    // Edited: the check was about the old address.
    await replaceTenantStore([{ ...tenant, adminEmail: "other@example.com" }], tenant.id);
    await recordConnectionHealth(tenant, { error: "The key file is missing" }, Number.MAX_SAFE_INTEGER);
    assert.deepEqual(onDisk(), before);
    // Removed.
    await replaceTenantStore([], null);
    await recordConnectionHealth(tenant, { error: "The key file is missing" }, Number.MAX_SAFE_INTEGER);
    assert.deepEqual(onDisk(), before);
  });

  it("forgets tenants that no longer exist when it next writes", async () => {
    const other = { ...tenant, id: "other" };
    await replaceTenantStore([tenant, other], tenant.id);
    await preflightTenantScopesCached(other, { fresh: true });
    assert.deepEqual(Object.keys(onDisk().tenants), ["other"]);
    await replaceTenantStore([tenant], tenant.id);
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

describe("healthIsStale", () => {
  const NOW = Date.parse("2026-12-23T12:00:00.000Z");
  const MINUTE = 60_000;
  const health = (minutesAgo: number, over: Partial<ConnectionHealth> = {}): ConnectionHealth => ({
    checkedAt: new Date(NOW - minutesAgo * MINUTE).toISOString(),
    permissionSet: "full", adminEmail: ADMIN, serviceAccountEmail: null, serviceAccountClientId: null,
    projectId: null, diagnosis: "ok", granted: [], missing: [], unclear: [], apis: [], adminRole: "super",
    suggestedSet: null, error: null,
    ...over,
  });
  const stale = (minutesAgo: number, over?: Partial<ConnectionHealth>) =>
    healthIsStale(health(minutesAgo, over), NOW);

  it("lets a good result stand for a day", () => {
    assert.equal(stale(23 * 60), false);
    assert.equal(stale(24 * 60 + 1), true);
  });

  it("lets a failed one stand for minutes, so an outage doesn't outlive itself", () => {
    for (const diagnosis of ["unreachable", "clock", "unknown", "incomplete", "not-delegated", "admin-email", "key-rejected", "key-file"] as const) {
      assert.equal(stale(4, { diagnosis }), false, diagnosis);
      assert.equal(stale(6, { diagnosis }), true, diagnosis);
    }
  });

  it("checks a partial one again after an hour, not on every visit", () => {
    // A permission left out can be how the admin wants it.
    for (const over of [
      { diagnosis: "missing" },
      { adminRole: "none" },
      { apis: [{ id: "gmail.googleapis.com", state: "disabled" }] },
    ] satisfies Array<Partial<ConnectionHealth>>) {
      assert.equal(stale(59, over), false);
      assert.equal(stale(61, over), true);
    }
  });

  it("does not trust a result from the future, or one with no time on it", () => {
    assert.equal(stale(-120), true);
    assert.equal(healthIsStale({ ...health(0), checkedAt: "" }, NOW), true);
  });
});

describe("environmentCredentialsConfigured", () => {
  const NAMES = ["GOOGLE_WORKSPACE_CLI_CREDENTIALS_FILE", "GOOGLE_WORKSPACE_ADMIN_EMAIL"] as const;
  /** Run with exactly these two set, and put them back afterwards. */
  function having(file: string | undefined, admin: string | undefined): boolean {
    const saved = NAMES.map((name) => process.env[name]);
    [file, admin].forEach((value, i) => {
      if (value === undefined) delete process.env[NAMES[i]];
      else process.env[NAMES[i]] = value;
    });
    try {
      return environmentCredentialsConfigured();
    } finally {
      saved.forEach((value, i) => {
        if (value === undefined) delete process.env[NAMES[i]];
        else process.env[NAMES[i]] = value;
      });
    }
  }

  it("needs a key and the admin address", () => {
    const file = path.join(TEST_DATA_DIR, "environment-key.json");
    fs.writeFileSync(file, keyText());
    assert.equal(having(undefined, undefined), false);
    assert.equal(having(file, undefined), false);
    assert.equal(having(file, " "), false);
    assert.equal(having(undefined, ADMIN), false);
    assert.equal(having(file, ADMIN), true);
  });

  it("does not take a path with no key behind it for a setup", () => {
    assert.equal(having("/path/to/service-account.json", "admin@yourdomain.com"), false);
    const other = path.join(TEST_DATA_DIR, "not-a-key.json");
    fs.writeFileSync(other, JSON.stringify({ web: { client_id: "x" } }));
    assert.equal(having(other, ADMIN), false);
  });

  it("so copying the example environment file sets nothing up by itself", () => {
    const active = fs
      .readFileSync(path.join(process.cwd(), ".env.example"), "utf-8")
      .split(/\r?\n/)
      .filter((line) => /^\s*[A-Z][A-Z0-9_]*=/.test(line))
      .map((line) => line.trim().split("=")[0]);
    assert.deepEqual(active, ["APP_PASSWORD"], "only what every install has to set");
  });
});
