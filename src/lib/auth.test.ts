/**
 * Sessions and sign-out.
 */
import { TEST_PASSWORD } from "./test-support/isolated-env";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import {
  clearRevokedSessions,
  createSessionToken,
  readSessionIdentity,
  revokeSessionToken,
  verifySessionToken,
} from "./auth";
import { deleteSsoConfig, saveSsoConfig } from "./sso-server";

beforeEach(async () => {
  process.env.APP_PASSWORD = TEST_PASSWORD;
  await clearRevokedSessions();
  await deleteSsoConfig();
});

/** Single sign-on that lets in example.com and one address outside it. */
const singleSignOn = (over: Record<string, unknown> = {}) =>
  saveSsoConfig({
    provider: "okta", issuer: "https://example.okta.com", clientId: "c", clientSecret: "s",
    redirectUri: "http://localhost:3000/api/auth/oidc/callback", enabled: true,
    allowedDomains: ["example.com"], allowedEmails: ["contractor@elsewhere.example"], ...over,
  });
/** What a restart leaves: only what is on disk. */
const restart = () => {
  delete (globalThis as unknown as Record<string, unknown>).__openAdminRevokedSessions;
};

/** A well-formed session token that this server never issued. */
function forgedToken(): string {
  const nonce = [...crypto.getRandomValues(new Uint8Array(16))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `v2.9999999999.${nonce}.eyJtIjoicGFzc3dvcmQifQ.${"ab".repeat(32)}`;
}

describe("session tokens", () => {
  it("verify, and carry the identity they were issued with", async () => {
    await singleSignOn();
    const token = await createSessionToken({ method: "oidc", email: "jane@example.com" });
    assert.equal(await verifySessionToken(token), true);
    assert.deepEqual(await readSessionIdentity(token), { method: "oidc", email: "jane@example.com" });
  });

  it("refuse a token with a forged signature or a changed expiry", async () => {
    const token = await createSessionToken();
    const parts = token.split(".");
    assert.equal(await verifySessionToken(forgedToken()), false);
    assert.equal(await verifySessionToken([...parts.slice(0, 4), "0".repeat(64)].join(".")), false);
    assert.equal(await verifySessionToken(["v2", "9999999999", ...parts.slice(2)].join(".")), false);
  });
});

describe("what ends a session before its time", () => {
  it("a changed password, for everyone who signed in with the old one", async () => {
    const before = await createSessionToken();
    assert.equal(await verifySessionToken(before), true);
    process.env.APP_PASSWORD = "another password altogether";
    assert.equal(await verifySessionToken(before), false);
    assert.equal(await verifySessionToken(await createSessionToken()), true);
  });

  it("being taken off the single sign-on list, for that person only", async () => {
    await singleSignOn();
    const jane = await createSessionToken({ method: "oidc", email: "jane@example.com" });
    const contractor = await createSessionToken({ method: "oidc", email: "contractor@elsewhere.example" });
    assert.equal(await verifySessionToken(contractor), true);
    await singleSignOn({ allowedEmails: [] });
    assert.equal(await verifySessionToken(contractor), false);
    assert.equal(await verifySessionToken(jane), true);
    // A changed password is no business of theirs.
    process.env.APP_PASSWORD = "another password altogether";
    assert.equal(await verifySessionToken(jane), true);
  });

  it("single sign-on being switched off, by an admin or on the server", async () => {
    await singleSignOn();
    const jane = await createSessionToken({ method: "oidc", email: "jane@example.com" });
    const admin = await createSessionToken();
    process.env.APP_SSO_DISABLED = "true";
    assert.equal(await verifySessionToken(jane), false);
    delete process.env.APP_SSO_DISABLED;
    assert.equal(await verifySessionToken(jane), true);
    await singleSignOn({ enabled: false });
    assert.equal(await verifySessionToken(jane), false);
    assert.equal(await verifySessionToken(admin), true);
  });

  it("asks Google's question about the organisation again too", async () => {
    await singleSignOn({ provider: "google", issuer: "https://accounts.google.com", allowedEmails: [] });
    const member = await createSessionToken({ method: "oidc", email: "jane@example.com", hostedDomain: "example.com" });
    const personal = await createSessionToken({ method: "oidc", email: "shared@example.com" });
    assert.equal(await verifySessionToken(member), true);
    assert.equal(await verifySessionToken(personal), false);
  });

  it("can't be got round by relabelling a password session", async () => {
    await singleSignOn();
    const [tag, exp, nonce, , sig] = (await createSessionToken()).split(".");
    const oidc = btoa(JSON.stringify({ m: "oidc", e: "jane@example.com" })).replace(/=+$/, "");
    assert.equal(await verifySessionToken([tag, exp, nonce, oidc, sig].join(".")), false);
  });
});

describe("signing out", () => {
  it("holds after the server has been restarted", async () => {
    const token = await createSessionToken();
    const other = await createSessionToken();
    await revokeSessionToken(token);
    restart();
    assert.equal(await verifySessionToken(token), false);
    assert.equal(await verifySessionToken(other), true);
  });

  it("stops the signed-out token working", async () => {
    const token = await createSessionToken();
    await revokeSessionToken(token);
    assert.equal(await verifySessionToken(token), false);
  });

  it("leaves other sessions alone", async () => {
    const a = await createSessionToken();
    const b = await createSessionToken();
    await revokeSessionToken(a);
    assert.equal(await verifySessionToken(b), true);
  });

  it("can't be undone by a flood of sign-outs carrying made-up cookies", async () => {
    const token = await createSessionToken();
    await revokeSessionToken(token);
    for (let i = 0; i < 10_050; i++) await revokeSessionToken(forgedToken());
    assert.equal(await verifySessionToken(token), false);
  });

  it("stays in force for every genuine sign-out, however many there are", async () => {
    const tokens = await Promise.all(Array.from({ length: 300 }, () => createSessionToken()));
    for (const t of tokens) await revokeSessionToken(t);
    for (const t of tokens) assert.equal(await verifySessionToken(t), false);
  });

  it("ignores junk without throwing", async () => {
    for (const junk of [undefined, null, "", "x", "v2.1.2.3", "v2.a.b.c.d", forgedToken()]) {
      await revokeSessionToken(junk);
    }
  });

  it("forgets a sign-out once the token has expired anyway", async () => {
    mock.timers.enable({ apis: ["Date"], now: Date.now() });
    try {
      const token = await createSessionToken();
      await revokeSessionToken(token);
      mock.timers.tick(13 * 60 * 60 * 1000);
      // Expired: refused for that reason, and the next sign-out prunes it.
      assert.equal(await verifySessionToken(token), false);
      await revokeSessionToken(await createSessionToken());
    } finally {
      mock.timers.reset();
    }
  });
});
