/**
 * Telling a service account key from the other files people pick by mistake.
 */
import assert from "node:assert/strict";
import { createPrivateKey } from "node:crypto";
import { describe, it } from "node:test";
import { inspectServiceAccountKey, MAX_KEY_FILE_BYTES } from "./service-account-key";
import { keyText, TEST_PEM } from "./test-support/test-key";

const key = keyText;

function problemOf(raw: string): string {
  const result = inspectServiceAccountKey(raw);
  assert.equal(result.ok, false, "expected the file to be refused");
  return result.ok ? "" : result.problem;
}

describe("inspectServiceAccountKey", () => {
  it("reads the address, client ID and project from a real key", () => {
    assert.deepEqual(inspectServiceAccountKey(key()), {
      ok: true,
      facts: {
        clientEmail: "open-admin@acme-admin-1234.iam.gserviceaccount.com",
        clientId: "100200300400500600700",
        projectId: "acme-admin-1234",
      },
    });
  });

  it("works out the project from the address when the key doesn't name it", () => {
    const result = inspectServiceAccountKey(key({ project_id: undefined }));
    assert.ok(result.ok);
    assert.equal(result.facts.projectId, "acme-admin-1234");
  });

  it("drops a client ID that is not a number, which would not be one", () => {
    const result = inspectServiceAccountKey(key({ client_id: "x&overwriteClientId=false" }));
    assert.ok(result.ok);
    assert.equal(result.facts.clientId, null);
  });

  it("names an OAuth client file for what it is", () => {
    for (const shape of ["installed", "web"]) {
      const raw = JSON.stringify({ [shape]: { client_id: "1-abc.apps.googleusercontent.com", client_secret: "s" } });
      assert.match(problemOf(raw), /OAuth client file, not a service account key/);
    }
  });

  it("names a personal sign-in file for what it is", () => {
    const raw = JSON.stringify({ type: "authorized_user", client_id: "x", refresh_token: "r" });
    assert.match(problemOf(raw), /one person's sign-in/);
  });

  it("refuses other kinds of Google credentials", () => {
    assert.match(problemOf(JSON.stringify({ type: "external_account" })), /another kind/);
  });

  it("refuses an empty file, a file that isn't JSON, and JSON that isn't a key", () => {
    assert.match(problemOf("  \n"), /empty/);
    assert.match(problemOf("-----BEGIN PRIVATE KEY-----"), /not JSON/);
    assert.match(problemOf("[1,2,3]"), /not a service account key/);
    assert.match(problemOf('{"name":"package"}'), /no client_email or private_key/);
  });

  it("refuses a key whose private key was cut short or edited", () => {
    const body = TEST_PEM.split("\n");
    const damaged: Record<string, string> = {
      "replaced by a word": "REDACTED",
      "missing its last line": body.slice(0, -2).join("\n"),
      // The two that used to get through, and fail at the first sign-in with
      // an error about decoder routines.
      "cut short in the middle": [...body.slice(0, 6), ...body.slice(-2)].join("\n"),
      "with its line breaks turned into text": TEST_PEM.replace(/\n/g, "\\n"),
      "with nothing between the lines": `${body[0]}\n${body[body.length - 2]}\n`,
      "a public key": TEST_PEM.replace(/PRIVATE KEY/g, "PUBLIC KEY"),
    };
    for (const [how, private_key] of Object.entries(damaged)) {
      assert.match(problemOf(key({ private_key })), /cut short or edited/, how);
    }
  });

  it("accepts a whole key however its lines are broken", () => {
    const variants = {
      "Windows line breaks": TEST_PEM.replace(/\n/g, "\r\n"),
      "one long line": TEST_PEM.replace(/([A-Za-z0-9+/=])\n(?=[A-Za-z0-9+/=])/g, "$1"),
      "the older RSA format": createPrivateKey(TEST_PEM).export({ type: "pkcs1", format: "pem" }).toString(),
    };
    for (const [how, private_key] of Object.entries(variants)) {
      assert.equal(inspectServiceAccountKey(key({ private_key })).ok, true, how);
    }
  });

  it("refuses a file far too large to be a key, without parsing it", () => {
    assert.match(problemOf(" ".repeat(MAX_KEY_FILE_BYTES) + key()), /too large/);
  });

  it("says where to get a key, and never repeats what was in the file", () => {
    const secret = "do-not-echo-0123456789";
    const messages = [
      problemOf(`{"private_key": "${secret}"`),
      problemOf(JSON.stringify({ type: "service_account", private_key: secret })),
      problemOf(JSON.stringify({ type: secret })),
    ];
    for (const message of messages) {
      assert.ok(!message.includes(secret), message);
    }
    assert.match(messages[0], /Keys, then Add key/);
  });
});
