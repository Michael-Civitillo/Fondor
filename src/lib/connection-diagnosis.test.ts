/**
 * One cause for a failed connection check, from Google's own error text.
 * The strings below are the ones Google's token endpoint really sends.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  describeDiagnosis,
  diagnose,
  diagnoseCheckError,
  type DiagnosisKind,
  type ScopeOutcome,
} from "./connection-diagnosis";

const ok: ScopeOutcome = { authorized: true, error: null };
const refused = (error: string): ScopeOutcome => ({ authorized: false, error });
const every = (error: string) => [refused(error), refused(error), refused(error)];

const NOT_DELEGATED =
  "unauthorized_client: Client is unauthorized to retrieve access tokens using this method, or client not authorized for any of the scopes requested.";

describe("diagnose", () => {
  it("is ok when every permission was granted", () => {
    assert.equal(diagnose([ok, ok]), "ok");
  });

  it("is 'missing' when some were granted, whatever the refusals say", () => {
    assert.equal(diagnose([ok, refused(NOT_DELEGATED)]), "missing");
    assert.equal(diagnose([ok, refused("invalid_grant: Invalid email or User ID")]), "missing");
  });

  it("tells the causes of a total refusal apart", () => {
    const cases: Array<[string, DiagnosisKind]> = [
      [NOT_DELEGATED, "not-delegated"],
      ["invalid_grant: Invalid email or User ID", "admin-email"],
      ["invalid_grant: Invalid JWT Signature.", "key-rejected"],
      ["invalid_grant: Invalid grant: account not found", "key-rejected"],
      ["invalid_client: The OAuth client was not found.", "key-rejected"],
      [
        "invalid_grant: Invalid JWT: Token must be a short-lived token (60 minutes) and in a reasonable timeframe. Check your iat and exp values in the JWT claim.",
        "clock",
      ],
      ["request to https://oauth2.googleapis.com/token failed, reason: getaddrinfo ENOTFOUND oauth2.googleapis.com", "unreachable"],
      ["The scope check timed out after 10 seconds", "unreachable"],
      ["something nobody has seen before", "unknown"],
    ];
    for (const [error, expected] of cases) {
      assert.equal(diagnose(every(error)), expected, error);
    }
  });

  it("names one cause only when every refusal agrees on it", () => {
    assert.equal(
      diagnose([refused(NOT_DELEGATED), refused("invalid_grant: Invalid email or User ID")]),
      "unknown"
    );
  });

  it("does not read 'iat' out of the middle of another word", () => {
    assert.equal(diagnose(every("deviation in the request")), "unknown");
  });
});

describe("diagnoseCheckError", () => {
  it("recognises a problem with the key file on the server", () => {
    assert.equal(diagnoseCheckError("The key file is not on the server at that path."), "key-file");
    assert.equal(diagnoseCheckError("boom"), "unknown");
  });
});

describe("describeDiagnosis", () => {
  const detail = { total: 15, missing: 2, adminEmail: "admn@example.com" };

  it("counts what is missing", () => {
    assert.equal(describeDiagnosis("missing", detail).title, "2 of 15 permissions are not authorised");
    assert.equal(
      describeDiagnosis("missing", { ...detail, missing: 1 }).title,
      "1 of 15 permissions is not authorised"
    );
  });

  it("names the address Google did not recognise", () => {
    assert.match(describeDiagnosis("admin-email", detail).title, /admn@example\.com/);
  });

  it("has something to do for every problem, and nothing for none", () => {
    const kinds: DiagnosisKind[] = [
      "missing", "not-delegated", "admin-email", "key-rejected", "clock", "unreachable", "key-file", "unknown",
    ];
    for (const kind of kinds) {
      const text = describeDiagnosis(kind, detail);
      assert.ok(text.title.length > 10 && text.advice.length > 10, kind);
    }
    assert.equal(describeDiagnosis("ok", detail).advice, "");
  });
});
