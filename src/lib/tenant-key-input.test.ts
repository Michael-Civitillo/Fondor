/**
 * The key a tenant is saved with: checked wherever it comes from, and stored
 * privately when the browser sent it.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { inspectKeyFileAt, storeUploadedKey } from "./credential-files";
import { namesAKey, resolveKeyInput } from "./tenant-key-input";
import { ValidationError } from "./validate";

const PEM = "-----BEGIN PRIVATE KEY-----\nMIIEvQ\n-----END PRIVATE KEY-----\n";
const keyText = (over: Record<string, unknown> = {}) =>
  JSON.stringify({
    type: "service_account",
    project_id: "acme-admin-1234",
    private_key: PEM,
    client_email: "Open.Admin@acme-admin-1234.iam.gserviceaccount.com",
    client_id: "100200300400500600700",
    ...over,
  });

let dir: string;
let saved: Record<string, string | undefined>;
before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "tenant-key-test-"));
  saved = {
    OPEN_ADMIN_DATA_DIR: process.env.OPEN_ADMIN_DATA_DIR,
    GWS_CREDENTIALS_DIR: process.env.GWS_CREDENTIALS_DIR,
  };
  process.env.OPEN_ADMIN_DATA_DIR = dir;
  delete process.env.GWS_CREDENTIALS_DIR;
});
after(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

const credentialsDir = () => path.join(dir, "credentials");
const storedFiles = () =>
  fs.existsSync(credentialsDir()) ? fs.readdirSync(credentialsDir()).sort() : [];

describe("storeUploadedKey", () => {
  it("writes the key into the credentials folder, readable by its owner only", async () => {
    const { path: stored, facts } = await storeUploadedKey(keyText());
    assert.equal(path.dirname(stored), credentialsDir());
    assert.match(path.basename(stored), /^open\.admin-[0-9a-f]{16}\.json$/);
    assert.equal(fs.readFileSync(stored, "utf-8"), keyText());
    assert.equal(facts.clientId, "100200300400500600700");
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(stored).mode & 0o777, 0o600);
    }
  });

  it("lands the same key on the same file, and another key on its own", async () => {
    const first = await storeUploadedKey(keyText());
    const again = await storeUploadedKey(keyText());
    assert.equal(again.path, first.path);
    const rotated = await storeUploadedKey(keyText({ private_key_id: "new" }));
    assert.notEqual(rotated.path, first.path);
    assert.equal(fs.readFileSync(first.path, "utf-8"), keyText());
  });

  it("writes nothing for a file that is not a key", async () => {
    const before = storedFiles();
    await assert.rejects(
      storeUploadedKey(JSON.stringify({ installed: { client_id: "x" } })),
      (e: unknown) => e instanceof ValidationError && /OAuth client file/.test(e.message)
    );
    await assert.rejects(storeUploadedKey("x".repeat(70 * 1024)), /too large/);
    assert.deepEqual(storedFiles(), before);
  });

  it("uses the operator's allowed folder when one is set", async () => {
    const allowed = path.join(dir, "allowed");
    fs.mkdirSync(allowed);
    process.env.GWS_CREDENTIALS_DIR = allowed;
    try {
      const { path: stored } = await storeUploadedKey(keyText({ client_id: "1234567" }));
      assert.equal(path.dirname(stored), allowed);
    } finally {
      delete process.env.GWS_CREDENTIALS_DIR;
    }
  });
});

describe("inspectKeyFileAt", () => {
  it("accepts a key where it is", () => {
    const file = path.join(dir, "here.json");
    fs.writeFileSync(file, keyText());
    const result = inspectKeyFileAt(file);
    assert.ok(result.ok);
    assert.equal(result.facts.projectId, "acme-admin-1234");
  });

  it("says what is wrong in the reader's terms", () => {
    const problem = (file: string) => {
      const result = inspectKeyFileAt(file);
      return result.ok ? "" : result.problem;
    };
    assert.match(problem(path.join(dir, "missing.json")), /no file at that path/);
    assert.match(problem(dir), /folder, not a key file/);
    const big = path.join(dir, "big.json");
    fs.writeFileSync(big, "x".repeat(200 * 1024));
    assert.match(problem(big), /too large/);
    const other = path.join(dir, "package.json");
    fs.writeFileSync(other, '{"name":"x"}');
    assert.match(problem(other), /not a service account key/);
  });
});

describe("resolveKeyInput", () => {
  it("knows whether a request names a key at all", () => {
    assert.equal(namesAKey({}), false);
    assert.equal(namesAKey({ credentialsFile: "  " }), false);
    assert.equal(namesAKey({ credentialsFile: "/srv/key.json" }), true);
    assert.equal(namesAKey({ keyFile: { content: "{}" } }), true);
  });

  it("stores an uploaded key and points at the stored copy", async () => {
    const resolved = await resolveKeyInput({
      keyFile: { name: "acme-admin-1234-abcdef.json", content: keyText({ client_id: "7654321" }) },
    });
    assert.equal(resolved.uploaded, true);
    assert.equal(path.dirname(resolved.path), credentialsDir());
    assert.equal(resolved.facts.clientId, "7654321");
  });

  it("never lets the browser choose where an upload is written", async () => {
    const resolved = await resolveKeyInput({
      keyFile: { name: "../../../../etc/cron.d/x.json", content: keyText() },
      credentialsFile: path.join(dir, "elsewhere.json"),
    });
    assert.equal(path.dirname(resolved.path), credentialsDir());
    assert.equal(fs.existsSync(path.join(dir, "elsewhere.json")), false);
  });

  it("checks a key already on the server, and leaves it where it is", async () => {
    const file = path.join(dir, "on-server.json");
    fs.writeFileSync(file, keyText());
    const before = storedFiles();
    const resolved = await resolveKeyInput({ credentialsFile: file });
    assert.deepEqual(resolved, {
      path: file,
      uploaded: false,
      facts: {
        clientEmail: "Open.Admin@acme-admin-1234.iam.gserviceaccount.com",
        clientId: "100200300400500600700",
        projectId: "acme-admin-1234",
      },
    });
    assert.deepEqual(storedFiles(), before);
  });

  it("refuses a path with no key at it, a relative path, and an empty upload", async () => {
    const refused = (body: Record<string, unknown>, pattern: RegExp) =>
      assert.rejects(
        resolveKeyInput(body),
        (e: unknown) => e instanceof ValidationError && pattern.test(e.message)
      );
    await refused({ credentialsFile: path.join(dir, "nope.json") }, /no file at that path/);
    await refused({ credentialsFile: "keys/key.json" }, /full path on the server/);
    await refused({ credentialsFile: path.join(dir, "key.txt") }, /\.json/);
    await refused({}, /key file is required/);
    await refused({ keyFile: { name: "k.json" } }, /arrived empty/);
    await refused({ keyFile: { content: "not json" } }, /not JSON/);
  });
});
