/**
 * What the import route tells a page about a batch Google cut short: a page
 * that knows the word sends the rest again, one that was opened before an
 * update has to be told that the rest was not added.
 */
import "./test-support/isolated-env";
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { NextRequest } from "next/server";
import { POST as importBatch } from "@/app/api/admin/mailbox-import/route";
import { createSessionToken, SESSION_COOKIE_NAME } from "./auth";
import { ADMIN, installFakeGoogle, json, networkError, quickWaits } from "./test-support/fake-google";

const BASE = "http://localhost:3000";
quickWaits();
const fake = installFakeGoogle();
let cookie = "";
before(async () => {
  process.env.GOOGLE_WORKSPACE_CLI_CREDENTIALS_FILE = fake.tenant().credentialsFile;
  process.env.GOOGLE_WORKSPACE_ADMIN_EMAIL = ADMIN;
  cookie = `${SESSION_COOKIE_NAME}=${await createSessionToken()}`;
});

/** Ten messages, of which Google takes four before the connection goes. */
async function sendTen(extra: object) {
  let taken = 0;
  fake.google.reset((call) => {
    if (call.url.pathname !== "/gmail/v1/users/me/messages") return undefined;
    return ++taken <= 4 ? json({ id: `m${taken}` }) : networkError("ENOTFOUND");
  });
  const messages = Array.from({ length: 10 }, () => ({ raw: "UmF3" }));
  const user = "alice@example.com";
  const res = await importBatch(
    new NextRequest(`${BASE}/api/admin/mailbox-import`, {
      method: "POST",
      headers: { origin: BASE, cookie, "content-type": "application/json" },
      body: JSON.stringify({ user, confirm: user, messages, ...extra }),
    })
  );
  return (await res.json()).data as { inserted: number; failed: number; errors: Array<{ index: number; message: string }>; interrupted?: object };
}

describe("a batch that was cut short", () => {
  it("leaves the rest to a page that will send it again", async () => {
    const out = await sendTen({ probe: false });
    assert.deepEqual([out.inserted, out.failed, out.errors], [4, 0, []]);
    assert.ok(out.interrupted);
  });

  it("accounts for every message to a page from before that was so", async () => {
    const out = await sendTen({});
    assert.deepEqual([out.inserted, out.failed, out.errors.length], [4, 6, 6]);
    assert.match(out.errors[0].message, /^Not added: /);
  });
});
