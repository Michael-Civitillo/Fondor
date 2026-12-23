/**
 * Which pages a tenant's permissions leave unusable, and that the map of
 * pages is complete: a page nobody listed would get no notice at all.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { PAGE_NEEDS, PAGES_WITHOUT_GOOGLE, pageVerdict, unmetLabels } from "./page-permissions";
import {
  AUDIT_SCOPES,
  DIRECTORY_USER_READONLY_SCOPE,
  REQUIRED_SCOPES,
} from "./required-scopes";

const APP = path.resolve(process.cwd(), "src", "app");
const FULL = REQUIRED_SCOPES.map((s) => s.scope);
const AUDIT = AUDIT_SCOPES.map((s) => s.scope);
const AUTH = "https://www.googleapis.com/auth/";

/** Every folder under src/app with a page.tsx, as the path it is served at. */
function pagePaths(dir = APP, route = ""): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.isDirectory()) {
      return entry.name === "api" ? [] : pagePaths(path.join(dir, entry.name), `${route}/${entry.name}`);
    }
    return entry.name === "page.tsx" ? [route || "/"] : [];
  });
}

describe("PAGE_NEEDS", () => {
  it("accounts for every page in the app, once", () => {
    const listed = [...Object.keys(PAGE_NEEDS), ...PAGES_WITHOUT_GOOGLE];
    assert.equal(new Set(listed).size, listed.length);
    assert.deepEqual(pagePaths().sort(), listed.sort());
  });

  it("only asks for permissions the full set has", () => {
    const full = new Set(FULL);
    for (const [page, entry] of Object.entries(PAGE_NEEDS)) {
      for (const need of entry.needs) {
        for (const scope of need.scopes) assert.ok(full.has(scope), `${page}: ${scope}`);
      }
      assert.ok(entry.needs.length > 0, page);
    }
  });
});

describe("pageVerdict", () => {
  it("finds nothing wrong on the full set when the check found everything", () => {
    for (const page of Object.keys(PAGE_NEEDS)) {
      assert.equal(pageVerdict(page, "full", { granted: FULL, missing: [] }), null, page);
    }
  });

  it("knows nothing about a page that isn't on the map", () => {
    assert.equal(pageVerdict("/no-such-page", "audit", null), null);
    assert.equal(pageVerdict("/tenants", "audit", null), null);
  });

  it("leaves the three audits whole on the audits-only set", () => {
    const check = { granted: AUDIT, missing: [] };
    assert.equal(pageVerdict("/activity-reports", "audit", check), null);
    assert.equal(pageVerdict("/security-check", "audit", check)?.page.length, 0);
    assert.equal(pageVerdict("/sharing-audit", "audit", check)?.page.length, 0);
  });

  it("says which part of an audit the audits-only set leaves out", () => {
    const security = pageVerdict("/security-check", "audit", null);
    assert.deepEqual(security?.parts.map((p) => p.part), ["Turning off forwarding from the results"]);
    assert.ok(security?.parts.every((p) => p.why === "set"));
    const sharing = pageVerdict("/sharing-audit", "audit", null);
    assert.match(sharing?.parts[0].part ?? "", /Shared drives/);
  });

  it("rules out every page that changes something, on the audits-only set", () => {
    const changing = [
      "/email-delegation", "/calendar-delegation", "/groups", "/email-transfer", "/calendar-transfer",
      "/drive-transfer", "/new-user", "/licenses", "/domain-change", "/offboarding", "/mailbox-import",
      "/bulk",
    ];
    for (const page of changing) {
      const verdict = pageVerdict(page, "audit", { granted: AUDIT, missing: [] });
      assert.ok(verdict && verdict.page.length > 0, page);
      assert.ok(verdict.page.every((need) => need.why === "set"), page);
    }
  });

  it("calls a page unusable when every one of its parts is out of reach, and not before", () => {
    // Bulk Operations is nothing but parts. On audits only none is left.
    const none = pageVerdict("/bulk", "audit", { granted: AUDIT, missing: [] });
    assert.deepEqual([none?.page.length, none?.parts.length], [4, 0]);
    // With one refused on the full set, the other three still work.
    const one = pageVerdict("/bulk", "full", { granted: FULL.slice(1), missing: [`${AUTH}calendar`] });
    assert.deepEqual([one?.page.length, one?.parts.map((p) => p.part)], [0, ["Calendar operations"]]);
  });

  it("does not let the read-only directory permission stand in for changing users", () => {
    const verdict = pageVerdict("/new-user", "audit", { granted: AUDIT, missing: [] });
    assert.deepEqual(unmetLabels(verdict?.page ?? []), ["Directory user"]);
    // A page that only lists accounts is content with the read-only one.
    assert.ok(AUDIT.includes(DIRECTORY_USER_READONLY_SCOPE));
    assert.equal(pageVerdict("/activity-reports", "audit", { granted: AUDIT, missing: [] }), null);
  });

  it("reports what the last check found refused, on the full set", () => {
    const groups = `${AUTH}admin.directory.group`;
    const check = { granted: FULL.filter((s) => s !== groups), missing: [groups] };
    const page = pageVerdict("/groups", "full", check);
    assert.equal(page?.page[0].why, "missing");
    assert.deepEqual(unmetLabels(page?.page ?? []), ["Directory groups"]);
    // The same gap takes away only a part of Offboarding.
    const offboarding = pageVerdict("/offboarding", "full", check);
    assert.equal(offboarding?.page.length, 0);
    assert.deepEqual(offboarding?.parts.map((p) => p.part), ["Removing group memberships"]);
    assert.equal(pageVerdict("/licenses", "full", check), null);
  });

  it("guesses nothing about a tenant that has never been checked", () => {
    assert.equal(pageVerdict("/groups", "full", null), null);
  });

  it("looks for the read-only directory permission on an audits-only tenant", () => {
    const check = {
      granted: AUDIT.filter((s) => s !== DIRECTORY_USER_READONLY_SCOPE),
      missing: [DIRECTORY_USER_READONLY_SCOPE],
    };
    const verdict = pageVerdict("/security-check", "audit", check);
    assert.equal(verdict?.page[0].why, "missing");
    assert.deepEqual(unmetLabels(verdict?.page ?? []), ["Directory user (read)"]);
  });
});
