/**
 * What a failed token request means, and one cause for a failed connection
 * check. The error codes and sentences below are the ones in the "JWT error
 * codes" table of Google's guide to service accounts.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  connectionIsHealthy,
  describeDiagnosis,
  diagnose,
  diagnoseCheckError,
  isPassingFault,
  tokenAnswerOf,
  type DiagnosisKind,
  type ScopeOutcome,
  type TokenAnswer,
} from "./connection-diagnosis";

/** The error the Google auth library throws for an answer from the token endpoint. */
const answered = (status: number, error: string, description = "") =>
  Object.assign(new Error(`${error}: ${description}`), {
    response: { status, data: { error, error_description: description } },
  });
/** The error it throws when nothing came back. */
const unanswered = (message: string, code?: string) => Object.assign(new Error(message), { code });

describe("tokenAnswerOf", () => {
  it("calls the three answers about a permission a refusal, and nothing else", () => {
    for (const code of ["unauthorized_client", "access_denied", "admin_policy_enforced"]) {
      assert.equal(tokenAnswerOf(answered(401, code, "whatever it says")), "refused", code);
    }
    for (const [code, sentence] of [
      ["invalid_grant", "Invalid email or User ID"],
      ["invalid_grant", "Invalid JWT Signature."],
      ["invalid_client", "The OAuth client was not found."],
      ["disabled_client", "The OAuth client was disabled."],
      ["invalid_scope", "Invalid OAuth scope or ID token audience provided."],
      ["org_internal", "This client is restricted to users within its organization."],
    ]) {
      assert.equal(tokenAnswerOf(answered(400, code, sentence)), "rejected", `${code}: ${sentence}`);
    }
  });

  it("does not take silence for a refusal, however the connection failed", () => {
    for (const e of [
      unanswered("request to https://oauth2.googleapis.com/token failed, reason: getaddrinfo ENOTFOUND oauth2.googleapis.com", "ENOTFOUND"),
      unanswered("connect ETIMEDOUT 142.250.1.1:443", "ETIMEDOUT"),
      // Four that used to come out as "Google's answer is not recognised".
      unanswered("connect ENETUNREACH 142.250.1.1:443", "ENETUNREACH"),
      unanswered("connect EHOSTUNREACH 142.250.1.1:443", "EHOSTUNREACH"),
      unanswered("Proxy connection ended before receiving CONNECT response", "ECONNRESET"),
      unanswered("self-signed certificate in certificate chain", "SELF_SIGNED_CERT_IN_CHAIN"),
      new Error("Token exchange timed out after 15s"),
      "not even an error",
      null,
    ]) {
      assert.equal(tokenAnswerOf(e), "none", String((e as Error)?.message ?? e));
    }
  });

  it("does not take a fault on Google's side, or a page from in between, for an answer", () => {
    assert.equal(tokenAnswerOf(answered(503, "internal_failure", "Backend Error")), "none");
    assert.equal(tokenAnswerOf(answered(429, "rate_limited", "Slow down")), "none");
    const html = Object.assign(new Error("Request failed"), {
      response: { status: 407, data: "<html>Proxy sign-in required</html>" },
    });
    assert.equal(tokenAnswerOf(html), "none");
  });

  it("recognises a key that can't sign", () => {
    assert.equal(
      tokenAnswerOf(unanswered("error:1E08010C:DECODER routines::unsupported", "ERR_OSSL_UNSUPPORTED")),
      "unsigned"
    );
  });
});

const granted: ScopeOutcome = { answer: "granted", error: null };
const outcome = (answer: TokenAnswer, error: string): ScopeOutcome => ({ answer, error });
const refused = outcome("refused", "unauthorized_client: Client is unauthorized to retrieve access tokens using this method, or client not authorized for any of the scopes requested.");
const silent = outcome("none", "connect ETIMEDOUT 142.250.1.1:443");
const badAddress = outcome("rejected", "invalid_grant: Invalid email or User ID");

describe("diagnose", () => {
  it("is ok when every permission was granted", () => {
    assert.equal(diagnose([granted, granted]), "ok");
  });

  it("is 'missing' when Google refused some of them", () => {
    assert.equal(diagnose([granted, refused]), "missing");
    assert.equal(diagnose([granted, refused, silent]), "missing");
  });

  it("is not 'missing' when some simply got no answer", () => {
    assert.equal(diagnose([granted, silent]), "incomplete");
    assert.equal(diagnose([granted, badAddress]), "incomplete");
  });

  it("tells the causes of a total failure apart", () => {
    const cases: Array<[TokenAnswer, string, DiagnosisKind]> = [
      ["refused", "unauthorized_client: Unauthorized client or scope in request.", "not-delegated"],
      ["refused", "access_denied: Requested client not authorized.", "not-delegated"],
      ["rejected", "invalid_grant: Invalid email or User ID", "admin-email"],
      ["rejected", "invalid_grant: Not a valid email", "admin-email"],
      ["rejected", "invalid_grant: Invalid JWT Signature.", "key-rejected"],
      ["rejected", "invalid_grant: Invalid grant: account not found", "key-rejected"],
      ["rejected", "invalid_client: The OAuth client was not found.", "key-rejected"],
      ["rejected", "disabled_client: The OAuth client was disabled.", "key-rejected"],
      [
        "rejected",
        "invalid_grant: Invalid JWT: Token must be a short-lived token (60 minutes) and in a reasonable timeframe. Check your iat and exp values in the JWT claim.",
        "clock",
      ],
      ["rejected", "org_internal: This client is restricted to users within its organization.", "unknown"],
      ["none", "getaddrinfo ENOTFOUND oauth2.googleapis.com", "unreachable"],
      ["none", "self-signed certificate in certificate chain", "unreachable"],
      ["unsigned", "error:1E08010C:DECODER routines::unsupported", "key-file"],
    ];
    for (const [answer, error, expected] of cases) {
      assert.equal(diagnose([1, 2, 3].map(() => outcome(answer, error))), expected, error);
    }
  });

  it("is not thrown off by a request or two that got lost on the way", () => {
    assert.equal(diagnose([refused, silent, refused]), "not-delegated");
    assert.equal(diagnose([badAddress, silent, badAddress]), "admin-email");
  });

  it("puts a wrong address before permissions that can't be judged without it", () => {
    assert.equal(diagnose([refused, badAddress]), "admin-email");
  });

  it("names no cause when Google's answers don't agree on one", () => {
    assert.equal(
      diagnose([badAddress, outcome("rejected", "invalid_grant: Invalid JWT Signature.")]),
      "unknown"
    );
  });

  it("does not read 'iat' out of the middle of another word", () => {
    assert.equal(diagnose([outcome("rejected", "deviation in the request")]), "unknown");
  });
});

describe("isPassingFault", () => {
  it("covers how things were at the moment, not how the tenant is set up", () => {
    for (const kind of ["unreachable", "incomplete", "clock", "unknown"] as const) {
      assert.equal(isPassingFault(kind), true, kind);
    }
    for (const kind of ["ok", "missing", "not-delegated", "admin-email", "key-rejected", "key-file"] as const) {
      assert.equal(isPassingFault(kind), false, kind);
    }
  });
});

describe("connectionIsHealthy", () => {
  const ok = { diagnosis: "ok", adminRole: "super", apis: [{ id: "a", state: "ok" }] } as const;

  it("takes everything a check looks at into account", () => {
    assert.equal(connectionIsHealthy(ok), true);
    assert.equal(connectionIsHealthy({ ...ok, adminRole: null, apis: [{ id: "a", state: "unknown" }] }), true);
    assert.equal(connectionIsHealthy({ ...ok, diagnosis: "incomplete" }), false);
    assert.equal(connectionIsHealthy({ ...ok, adminRole: "none" }), false);
    assert.equal(connectionIsHealthy({ ...ok, apis: [{ id: "a", state: "disabled" }] }), false);
    assert.equal(connectionIsHealthy({ ...ok, error: "The key file is gone" }), false);
  });
});

describe("diagnoseCheckError", () => {
  it("recognises a problem with the key file on the server", () => {
    assert.equal(diagnoseCheckError("The key file is not on the server at that path."), "key-file");
    assert.equal(diagnoseCheckError("boom"), "unknown");
  });
});

describe("describeDiagnosis", () => {
  const detail = { total: 15, missing: 2, unclear: 1, adminEmail: "admn@example.com" };
  const PROBLEMS: DiagnosisKind[] = [
    "missing", "incomplete", "not-delegated", "admin-email", "key-rejected", "clock", "unreachable", "key-file", "unknown",
  ];

  it("counts what is missing, and what got no answer, separately", () => {
    assert.equal(describeDiagnosis("missing", detail).title, "2 of 15 permissions are not authorised");
    assert.equal(
      describeDiagnosis("missing", { ...detail, missing: 1 }).title,
      "1 of 15 permissions is not authorised"
    );
    assert.equal(
      describeDiagnosis("incomplete", detail).title,
      "No clear answer from Google for 1 of 15 permissions"
    );
  });

  it("names the address Google did not recognise", () => {
    assert.match(describeDiagnosis("admin-email", detail).title, /admn@example\.com/);
  });

  it("has something to do for every problem, and nothing for none", () => {
    for (const kind of PROBLEMS) {
      const text = describeDiagnosis(kind, detail);
      assert.ok(text.title.length > 10 && text.advice.length > 10, kind);
    }
    assert.equal(describeDiagnosis("ok", detail).advice, "");
  });

  it("never points at something on the page, since it is read on several", () => {
    for (const kind of PROBLEMS) {
      assert.doesNotMatch(describeDiagnosis(kind, detail).advice, /\b(below|above|here)\b/i, kind);
    }
    // Where a key can be uploaded, once the setup guide has saved one.
    for (const kind of ["key-rejected", "key-file"] as const) {
      assert.match(describeDiagnosis(kind, detail).advice, /Tenants page/, kind);
    }
  });
});
