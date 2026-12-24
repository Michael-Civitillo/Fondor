/**
 * An export that stopped at a limit, and that the operator carried on with:
 * what the route makes of `impatient`.
 */
import "./test-support/isolated-env";
import assert from "node:assert/strict";
import { before, beforeEach, describe, it } from "node:test";
import { NextRequest } from "next/server";
import { GET as exportPage } from "@/app/api/admin/mailbox-export/route";
import { createSessionToken, SESSION_COOKIE_NAME } from "./auth";
import { ADMIN, googleError, installFakeGoogle, json, quickWaits } from "./test-support/fake-google";

quickWaits();
const fake = installFakeGoogle();
let cookie = "";
before(async () => {
  process.env.GOOGLE_WORKSPACE_CLI_CREDENTIALS_FILE = fake.tenant().credentialsFile;
  process.env.GOOGLE_WORKSPACE_ADMIN_EMAIL = ADMIN;
  cookie = `${SESSION_COOKIE_NAME}=${await createSessionToken()}`;
});

/** Three messages; those in `limited` are refused for a limit every time. */
let limited = new Set<string>();
beforeEach(() =>
  fake.google.reset((call) => {
    const path = call.url.pathname;
    if (path === "/gmail/v1/users/me/messages") return json({ messages: [{ id: "a" }, { id: "b" }, { id: "c" }] });
    if (path === "/gmail/v1/users/me/labels") return json({ labels: [] });
    const id = path.split("/").pop()!;
    return limited.has(id)
      ? googleError(429, "Too many concurrent requests for user.", "rateLimitExceeded")
      : json({ id, raw: "UmF3" });
  })
);

const ask = async (extra: string) => {
  const res = await exportPage(
    new NextRequest(`http://localhost:3000/api/admin/mailbox-export?user=dave@example.com${extra}`, {
      headers: { cookie },
    })
  );
  return { status: res.status, body: await res.json() };
};

describe("an export the operator carried on with", () => {
  it("leaves out what Gmail still refuses for a limit, and only then", async () => {
    limited = new Set(["c"]);
    // Asked for as the page asks while it waits: the limit is the answer.
    // (Not the status: an answer that took its time has begun as a 200.)
    const waiting = await ask("&pendingIds=c");
    assert.deepEqual([waiting.body.success, waiting.body.retry, waiting.body.limited], [false, true, true]);
    // Carried on by hand, with the others served: left out, and named.
    const insisted = await ask("&pendingIds=c&impatient=true");
    assert.deepEqual(
      [insisted.status, insisted.body.data.messages, insisted.body.data.skipped, insisted.body.data.pendingIds],
      [200, [], [{ id: "c", error: "Too many concurrent requests for user." }], null]
    );
  });

  it("takes no such word at the start of an export, or while nothing is served", async () => {
    limited = new Set(["c"]);
    const first = await ask("&impatient=true");
    assert.deepEqual(
      [first.body.data.messages.map((m: { id: string }) => m.id), first.body.data.skipped, first.body.data.pendingIds],
      [["a", "b"], [], ["c"]]
    );
    limited = new Set(["a", "b", "c"]);
    const all = await ask("&pendingIds=a,b,c&impatient=true");
    assert.deepEqual([all.body.success, all.body.retry, all.body.limited], [false, true, true]);
  });
});
