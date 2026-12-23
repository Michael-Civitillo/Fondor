/**
 * Offboarding, one step at a time, the way the page calls it.
 */
import "./test-support/isolated-env";
import assert from "node:assert/strict";
import { before, beforeEach, describe, it } from "node:test";
import { NextRequest } from "next/server";
import { POST as step } from "@/app/api/offboarding/step/route";
import { createSessionToken, SESSION_COOKIE_NAME } from "./auth";
import { replaceTenantStore } from "./tenants-server";
import { ADMIN, installFakeGoogle, json, type Call } from "./test-support/fake-google";

const BASE = "http://localhost:3000";
const LEAVER = "ann@example.com";
const fake = installFakeGoogle();
const google = fake.google;
let cookie: string;
before(async () => {
  cookie = `${SESSION_COOKIE_NAME}=${await createSessionToken()}`;
  await replaceTenantStore([fake.tenant()], fake.tenant().id);
});

const updates = () => google.calls.filter((c) => c.method === "PUT" || c.method === "PATCH");
beforeEach(() =>
  google.reset((call: Call) => {
    const path = decodeURIComponent(call.url.pathname);
    if (path.endsWith("/domains")) return json({ domains: [{ domainName: "example.com", isPrimary: true, verified: true }] });
    if (path.startsWith("/admin/directory/v1/users/")) {
      const email = path.split("/").pop();
      return json({ id: `id-${email}`, primaryEmail: email, suspended: false, name: { fullName: "Someone" } });
    }
    if (path.endsWith("/datatransfer/v1/applications")) return json({ applications: [{ id: "55", name: "Drive and Docs" }] });
    if (path.endsWith("/datatransfer/v1/transfers")) return json({ id: "transfer-1" });
    return undefined;
  })
);

const run = async (name: string, extra: Record<string, unknown> = {}) => {
  const res = await step(
    new NextRequest(`${BASE}/api/offboarding/step`, {
      method: "POST",
      headers: { origin: BASE, cookie, "content-type": "application/json" },
      body: JSON.stringify({ step: name, user: LEAVER, confirm: LEAVER, ...extra }),
    })
  );
  return { status: res.status, body: await res.json() };
};

describe("changing the leaver's password", () => {
  it("sets one that nobody is shown, and leaves the account active", async () => {
    const passwords = new Set<string>();
    for (let i = 0; i < 2; i++) {
      google.calls.length = 0;
      const { status, body } = await run("password");
      assert.equal(status, 200, body.error);
      const [update] = updates();
      assert.deepEqual(Object.keys(update.body as object).sort(), ["changePasswordAtNextLogin", "password"]);
      const { password, changePasswordAtNextLogin } = update.body as { password: string; changePasswordAtNextLogin: boolean };
      // Not one to be changed at the next sign-in: there is to be none.
      assert.equal(changePasswordAtNextLogin, false);
      assert.ok(password.length >= 24, String(password.length));
      assert.ok(!JSON.stringify(body).includes(password));
      passwords.add(password);
    }
    assert.equal(passwords.size, 2, "a new one each time");
  });

  it("is refused for the account Open Admin acts as", async () => {
    const { status, body } = await run("password", { user: ADMIN, confirm: ADMIN });
    assert.equal(status, 400);
    assert.match(body.error, /lock Open Admin out/);
    assert.equal(updates().length, 0);
  });
});

describe("handing over the Drive", () => {
  it("is refused at once for somebody outside, and says why", async () => {
    const outside = "someone@elsewhere.example";
    const { status, body } = await run("drive", { successor: outside, confirmExternal: outside });
    assert.equal(status, 400);
    assert.match(body.error, /inside the organisation, and someone@elsewhere\.example is outside it/);
    assert.equal(google.calls.filter((c) => c.method === "POST").length, 0);
  });

  it("goes through for somebody inside", async () => {
    assert.equal((await run("drive", { successor: "bob@example.com" })).status, 200);
  });
});
