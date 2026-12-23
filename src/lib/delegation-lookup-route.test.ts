/**
 * Delegate Lookup, the way the page asks: the first page, then the rest.
 */
import "./test-support/isolated-env";
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { NextRequest } from "next/server";
import { GET as start, POST as goOn } from "@/app/api/admin/delegation-lookup/route";
import { createSessionToken, SESSION_COOKIE_NAME } from "./auth";
import { replaceTenantStore } from "./tenants-server";
import { installFakeGoogle, json } from "./test-support/fake-google";

const URL_ = "http://localhost:3000/api/admin/delegation-lookup";
const fake = installFakeGoogle();
const google = fake.google;
let headers: Record<string, string>;
before(async () => {
  headers = {
    origin: "http://localhost:3000",
    cookie: `${SESSION_COOKIE_NAME}=${await createSessionToken()}`,
    "content-type": "application/json",
  };
  await replaceTenantStore([fake.tenant()], fake.tenant().id);
});

/** Sam, with these addresses on the profile; two pages of one mailbox each. */
const tenantWith = (addresses: string[]) =>
  google.reset((call) => {
    const path = decodeURIComponent(call.url.pathname);
    if (path === "/admin/directory/v1/users/sam@example.com") {
      return json({
        primaryEmail: "sam@example.com",
        name: { fullName: "Sam" },
        emails: addresses.map((address) => ({ address })),
      });
    }
    if (path === "/admin/directory/v1/users") {
      const second = call.url.searchParams.get("pageToken") === "p2";
      return json({
        users: [{ primaryEmail: second ? "two@example.com" : "one@example.com", name: { fullName: "x" } }],
        nextPageToken: second ? undefined : "p2",
      });
    }
    if (path.endsWith("/settings/delegates")) {
      return json({ delegates: [{ delegateEmail: "alias599@example.com", verificationStatus: "accepted" }] });
    }
    return undefined;
  });

const first = async () => (await start(new NextRequest(`${URL_}?delegate=sam@example.com`, { headers }))).json();
const next = async (body: object) => {
  const res = await goOn(new NextRequest(URL_, { method: "POST", headers, body: JSON.stringify(body) }));
  return { status: res.status, body: await res.json() };
};

describe("looking up a delegate", () => {
  it("works to the end for somebody with hundreds of addresses", async () => {
    tenantWith(Array.from({ length: 651 }, (_, i) => `alias${i}@example.com`));
    const { data } = await first();
    assert.equal(data.addresses.length, 652);
    assert.deepEqual(data.matches.map((m: { owner: string }) => m.owner), ["one@example.com"]);
    const rest = await next({ delegate: "sam@example.com", pageToken: data.nextPageToken, addresses: data.addresses });
    assert.equal(rest.status, 200, rest.body.error);
    assert.deepEqual(rest.body.data.matches.map((m: { owner: string }) => m.owner), ["two@example.com"]);
    assert.equal(rest.body.data.nextPageToken, null);
    assert.equal(rest.body.data.delegate, null);
  });

  it("is not stopped by a contact address that is no address", async () => {
    tenantWith(["alias599@example.com", "ask reception", "sam @ home", ""]);
    const { data } = await first();
    assert.deepEqual(data.addresses, ["sam@example.com", "alias599@example.com"]);
    const rest = await next({ delegate: "sam@example.com", pageToken: "p2", addresses: data.addresses });
    assert.equal(rest.status, 200, rest.body.error);
  });

  it("refuses a continuation that isn't one", async () => {
    tenantWith([]);
    const old = await start(new NextRequest(`${URL_}?delegate=sam@example.com&pageToken=p2`, { headers }));
    assert.equal(old.status, 400);
    assert.match((await old.json()).error, /Reload this page/);
    const addresses = ["sam@example.com"];
    for (const body of [
      { delegate: "sam@example.com", addresses },
      { delegate: "sam@example.com", pageToken: "p2" },
      { delegate: "sam@example.com", pageToken: "p2", addresses: ["other@example.com"] },
      { delegate: "sam@example.com", pageToken: "p2", addresses: Array(1001).fill("a@example.com") },
    ]) {
      assert.equal((await next(body)).status, 400);
    }
    assert.equal(google.calls.length, 0);
  });
});
