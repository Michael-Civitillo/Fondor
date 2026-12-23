/**
 * The one list of permissions. These tests are what keep it the one list: the
 * library must not ask Google for a scope the setup pages don't tell the
 * operator to authorise.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  apiForScope,
  apisForSet,
  AUDIT_SCOPES,
  DIRECTORY_USER_READONLY_SCOPE,
  DIRECTORY_USER_SCOPE,
  normalisePermissionSet,
  PERMISSION_SETS,
  REQUIRED_APIS,
  REQUIRED_SCOPES,
  scopeForSet,
  scopesForSet,
} from "./required-scopes";
import { usedScopes } from "./preflight";

const SRC = path.resolve(process.cwd(), "src");

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return /\.(ts|tsx)$/.test(entry.name) && !/\.test\.ts$/.test(entry.name) ? [full] : [];
  });
}

describe("REQUIRED_SCOPES", () => {
  it("lists each scope once, with a name and what it is for", () => {
    const scopes = REQUIRED_SCOPES.map((s) => s.scope);
    assert.equal(new Set(scopes).size, scopes.length);
    for (const s of REQUIRED_SCOPES) {
      assert.match(s.scope, /^https:\/\/(www\.googleapis\.com\/auth\/[a-z._]+|mail\.google\.com\/)$/);
      assert.ok(s.label.length > 2 && s.feature.length > 5, s.scope);
    }
  });

  it("is exactly what the scope check asks Google about", () => {
    assert.deepEqual(usedScopes("full"), REQUIRED_SCOPES.map((s) => s.scope));
  });

  it("covers every scope the app's own code asks for", () => {
    // Any Google scope written out in the source that isn't on a list is a
    // feature whose permission nobody is told to authorise.
    const listed = new Set([...REQUIRED_SCOPES, ...AUDIT_SCOPES].map((s) => s.scope));
    // Scopes the app names without ever requesting: the ones it tests its own
    // key for NOT having, and the names it shows for other apps' access.
    const namedOnly = new Set([
      path.join(SRC, "lib", "preflight.ts"),
      path.join(SRC, "lib", "security-check.ts"),
    ]);
    const missing = new Map<string, string>();
    for (const file of sourceFiles(SRC)) {
      if (namedOnly.has(file)) continue;
      const text = fs.readFileSync(file, "utf-8");
      for (const [scope] of text.matchAll(/https:\/\/www\.googleapis\.com\/auth\/[a-z._]+/g)) {
        if (!listed.has(scope)) missing.set(scope, path.relative(SRC, file));
      }
    }
    assert.deepEqual([...missing], []);
  });

  it("is the list the README tells people to authorise", () => {
    const readme = fs.readFileSync(path.resolve(process.cwd(), "README.md"), "utf-8");
    const inReadme = new Set(
      [...readme.matchAll(/https:\/\/www\.googleapis\.com\/auth\/[a-z._]+/g)].map((m) => m[0])
    );
    // Both lists are printed there: everything, and the audits-only one.
    const both = new Set([...REQUIRED_SCOPES, ...AUDIT_SCOPES].map((s) => s.scope));
    assert.deepEqual([...inReadme].sort(), [...both].sort());
  });

  it("no page keeps a list of its own", () => {
    for (const page of ["app/setup/page.tsx"]) {
      const text = fs.readFileSync(path.join(SRC, page), "utf-8");
      assert.ok(text.includes("@/lib/required-scopes"), page);
      assert.doesNotMatch(text, /googleapis\.com\/auth\//, page);
    }
  });
});

describe("the audits-only set", () => {
  const full = REQUIRED_SCOPES.map((s) => s.scope);
  const audit = AUDIT_SCOPES.map((s) => s.scope);

  it("is the full set with less in it, and the directory permission made read-only", () => {
    assert.ok(audit.length < full.length);
    for (const scope of audit) {
      assert.ok(scope === DIRECTORY_USER_READONLY_SCOPE || full.includes(scope), scope);
    }
    assert.ok(audit.includes(DIRECTORY_USER_READONLY_SCOPE));
    assert.ok(!audit.includes(DIRECTORY_USER_SCOPE));
    assert.ok(!full.includes(DIRECTORY_USER_READONLY_SCOPE));
  });

  it("leaves out everything that reads mail, writes to Drive or calendars, or edits users and groups", () => {
    for (const scope of audit) {
      assert.doesNotMatch(
        scope,
        /auth\/(drive|calendar|gmail\.(insert|labels|readonly|settings\.sharing)|admin\.(datatransfer|directory\.(group|user))|apps\.licensing)$/,
        scope
      );
    }
  });

  it("marks as read-only exactly the scopes Google itself calls read-only", () => {
    for (const s of [...REQUIRED_SCOPES, ...AUDIT_SCOPES]) {
      assert.equal(Boolean(s.readOnly), /readonly$/.test(s.scope), s.scope);
    }
    // Two of the six are not: the page that offers the set has to say so.
    assert.equal(AUDIT_SCOPES.filter((s) => !s.readOnly).length, 2);
  });

  it("describes every scope it lists", () => {
    for (const s of AUDIT_SCOPES) {
      assert.ok(s.label.length > 2 && s.feature.length > 5, s.scope);
    }
    assert.deepEqual(PERMISSION_SETS.map((s) => s.id), ["full", "audit"]);
  });

  it("swaps the directory permission, and only that one, when a set asks for it", () => {
    assert.equal(scopeForSet(DIRECTORY_USER_SCOPE, "audit"), DIRECTORY_USER_READONLY_SCOPE);
    assert.equal(scopeForSet(DIRECTORY_USER_SCOPE, "full"), DIRECTORY_USER_SCOPE);
    assert.equal(scopeForSet(DIRECTORY_USER_SCOPE, undefined), DIRECTORY_USER_SCOPE);
    for (const scope of full.filter((s) => s !== DIRECTORY_USER_SCOPE)) {
      assert.equal(scopeForSet(scope, "audit"), scope);
    }
  });

  it("treats anything but 'audit' as the full set", () => {
    for (const value of [undefined, null, "", "full", "AUDIT", "everything", 1, {}]) {
      assert.equal(normalisePermissionSet(value), "full", String(value));
    }
    assert.equal(normalisePermissionSet("audit"), "audit");
    assert.equal(scopesForSet(undefined), REQUIRED_SCOPES);
    assert.equal(scopesForSet("audit"), AUDIT_SCOPES);
  });
});

describe("REQUIRED_APIS", () => {
  it("knows which API every scope on either list belongs to", () => {
    const ids = new Set(REQUIRED_APIS.map((a) => a.id));
    for (const s of [...REQUIRED_SCOPES, ...AUDIT_SCOPES]) {
      const api = apiForScope(s.scope);
      assert.ok(api && ids.has(api), s.scope);
    }
    assert.equal(apiForScope("https://www.googleapis.com/auth/cloud-platform"), null);
  });

  it("asks an audits-only tenant to enable only the APIs its permissions use", () => {
    assert.deepEqual(
      apisForSet("audit").map((a) => a.id).sort(),
      ["admin.googleapis.com", "drive.googleapis.com", "gmail.googleapis.com"]
    );
    assert.deepEqual(apisForSet("full"), REQUIRED_APIS);
  });

  it("gives every API an id the Cloud console's enable link accepts", () => {
    for (const api of REQUIRED_APIS) {
      assert.match(api.id, /^[a-z0-9.-]+\.googleapis\.com$/, api.name);
    }
    assert.equal(new Set(REQUIRED_APIS.map((a) => a.id)).size, REQUIRED_APIS.length);
  });


  it("includes the API each family of scopes belongs to", () => {
    const names = REQUIRED_APIS.map((a) => a.name);
    assert.equal(new Set(names).size, names.length);
    for (const needed of ["Gmail API", "Google Calendar API", "Admin SDK API", "Google Drive API", "Enterprise License Manager API"]) {
      assert.ok(names.includes(needed), needed);
    }
  });
});
