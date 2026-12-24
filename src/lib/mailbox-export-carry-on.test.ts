/**
 * An export that stopped at a limit, and that the operator carried on with:
 * what the page remembers of it from one request to the next, and what the
 * route makes of `impatient` and `served`.
 */
import "./test-support/isolated-env";
import assert from "node:assert/strict";
import { before, beforeEach, describe, it } from "node:test";
import { NextRequest } from "next/server";
import { GET as exportPage } from "@/app/api/admin/mailbox-export/route";
import { createSessionToken, SESSION_COOKIE_NAME } from "./auth";
import type { JobReply } from "./job-request";
import { ExportCarryOn } from "./mailbox-export-carry-on";
import { ADMIN, googleError, installFakeGoogle, json, quickWaits } from "./test-support/fake-google";

quickWaits();
const fake = installFakeGoogle();
let cookie = "";
before(async () => {
  process.env.GOOGLE_WORKSPACE_CLI_CREDENTIALS_FILE = fake.tenant().credentialsFile;
  process.env.GOOGLE_WORKSPACE_ADMIN_EMAIL = ADMIN;
  cookie = `${SESSION_COOKIE_NAME}=${await createSessionToken()}`;
});

/** The messages of the mailbox; those in `limited` are refused for a limit every time. */
let mailbox = ["a", "b", "c"];
let limited = new Set<string>();
const LIST = "/gmail/v1/users/me/messages";
beforeEach(() =>
  fake.google.reset((call) => {
    const path = call.url.pathname;
    if (path === LIST) return json({ messages: mailbox.map((id) => ({ id })) });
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

  it("takes the word wherever the export is: at its start, and at a new page of the mailbox", async () => {
    limited = new Set(["c"]);
    // Not said: the message stays to be asked for.
    const unsaid = await ask("");
    assert.deepEqual(
      [unsaid.body.data.messages.map((m: { id: string }) => m.id), unsaid.body.data.skipped, unsaid.body.data.pendingIds],
      [["a", "b"], [], ["c"]]
    );
    for (const where of ["", "&pageToken=next"]) {
      const said = await ask(`${where}&impatient=true`);
      assert.deepEqual(
        [said.body.data.messages.map((m: { id: string }) => m.id), said.body.data.skipped.map((m: { id: string }) => m.id), said.body.data.pendingIds],
        [["a", "b"], ["c"], null],
        where
      );
    }
  });

  it("gets an export started when the newest messages are all refused for a limit", async () => {
    // Nothing is handed over, so the export stops before it has begun.
    // Starting again would meet the same three: carrying on gets past them.
    mailbox = ["a", "b", "c", "d", "e", "f"];
    limited = new Set(["a", "b", "c"]);
    try {
      const stopped = await ask("");
      assert.deepEqual([stopped.body.success, stopped.body.retry, stopped.body.limited], [false, true, true]);
      const carriedOn = await ask("&impatient=true");
      assert.deepEqual(
        [
          carriedOn.body.data.messages.map((m: { id: string }) => m.id),
          carriedOn.body.data.skipped.map((m: { id: string }) => m.id).sort(),
          carriedOn.body.data.pendingIds,
        ],
        [["d", "e", "f"], ["a", "b", "c"], null]
      );
    } finally {
      mailbox = ["a", "b", "c"];
    }
  });

  it("leaves out nothing while nothing is served", async () => {
    limited = new Set(["a", "b", "c"]);
    const all = await ask("&pendingIds=a,b,c&impatient=true");
    assert.deepEqual([all.body.success, all.body.retry, all.body.limited], [false, true, true]);
    const start = await ask("&impatient=true");
    assert.deepEqual([start.body.success, start.body.retry, start.body.limited], [false, true, true]);
  });

  it("compares with the message the page names as served, and takes no other shape for one", async () => {
    limited = new Set(["c"]);
    const told = await ask("&pendingIds=c&impatient=true&served=b");
    assert.deepEqual(told.body.data.skipped.map((m: { id: string }) => m.id), ["c"]);
    const asked = fake.google.calls.filter((c) => c.url.pathname.startsWith(LIST));
    assert.deepEqual(
      [asked.filter((c) => c.url.pathname === LIST).length, asked.filter((c) => c.url.pathname.endsWith("/b")).length],
      [0, 4]
    );
    for (const bad of ["b/../c", "b c", "x".repeat(129), ""]) {
      const res = await ask(`&pendingIds=c&served=${encodeURIComponent(bad)}`);
      assert.deepEqual([res.status, res.body.error], [400, "served is malformed"], bad);
    }
  });
});

describe("what the page keeps of an export from one request to the next", () => {
  const LIMIT: JobReply<unknown> = { ok: false, error: "Rate Limit Exceeded", stop: "unreachable", limited: true };
  const AWAY: JobReply<unknown> = { ok: false, error: "Could not reach the server.", stop: "unreachable" };
  const SIGNED_OUT: JobReply<unknown> = { ok: false, error: "Your session has ended.", stop: "signed-out" };
  const REFUSED: JobReply<unknown> = { ok: false, error: "No such user", stop: null };

  it("says nothing before anything has happened", () => {
    assert.equal(new ExportCarryOn().query(), "");
  });

  it("names the last message that was served, and keeps it when a request brings none", () => {
    const carry = new ExportCarryOn();
    carry.answered(["a", "b"]);
    assert.equal(carry.query(), "&served=b");
    carry.answered([]);
    assert.equal(carry.query(), "&served=b");
    carry.answered(["c"]);
    assert.equal(carry.query(), "&served=c");
  });

  it("says that a limit was waited out, and for nothing else that stopped the export", () => {
    for (const [reply, said] of [[LIMIT, true], [AWAY, false], [SIGNED_OUT, false], [REFUSED, false]] as const) {
      const carry = new ExportCarryOn();
      carry.carriedOn(reply);
      assert.equal(carry.query(), said ? "&impatient=true" : "", reply.ok ? "" : reply.error);
    }
  });

  it("keeps saying so until a request has been answered", () => {
    const carry = new ExportCarryOn();
    carry.answered(["a"]);
    carry.carriedOn(LIMIT);
    assert.equal(carry.query(), "&served=a&impatient=true");
    // The session ended at that request, and the operator signed in again:
    // the limit has been waited out all the same. So with a server that
    // could not be reached for a while.
    carry.carriedOn(SIGNED_OUT);
    assert.equal(carry.query(), "&served=a&impatient=true");
    carry.carriedOn(AWAY);
    assert.equal(carry.query(), "&served=a&impatient=true");
    // Answered: the next limit is waited for anew.
    carry.answered(["b"]);
    assert.equal(carry.query(), "&served=b");
    carry.answered([]);
    carry.carriedOn(LIMIT);
    carry.answered([]);
    assert.equal(carry.query(), "&served=b");
  });

  it("offers to carry on with mail in the file, and without any only past a limit", () => {
    const carry = new ExportCarryOn();
    for (const reply of [LIMIT, AWAY, SIGNED_OUT, REFUSED]) assert.equal(carry.mayCarryOn(reply, 120), true);
    assert.equal(carry.mayCarryOn(LIMIT, 0), true);
    for (const reply of [AWAY, SIGNED_OUT, REFUSED]) assert.equal(carry.mayCarryOn(reply, 0), false);
  });

  it("keeps offering it to an export that has carried on past a limit, whatever stops it next", () => {
    // Stopped by a limit before anything was exported, and carried on. The
    // session ends at that request: without the offer there was "Start
    // export" alone, to wait out the same limit for the same minutes.
    const carry = new ExportCarryOn();
    carry.carriedOn(LIMIT);
    for (const reply of [AWAY, SIGNED_OUT, REFUSED]) assert.equal(carry.mayCarryOn(reply, 0), true);
    // Carried on with after signing in again, the word is still said.
    carry.carriedOn(SIGNED_OUT);
    assert.equal(carry.query(), "&impatient=true");
    // And so once that request was answered, with every message left out:
    // nothing is in the file, and the wait is still there to lose.
    carry.answered([]);
    for (const reply of [AWAY, SIGNED_OUT, REFUSED]) assert.equal(carry.mayCarryOn(reply, 0), true);
    assert.equal(carry.query(), "");
    // Not for an export that carried on past something else.
    const other = new ExportCarryOn();
    other.carriedOn(AWAY);
    other.carriedOn(SIGNED_OUT);
    for (const reply of [AWAY, SIGNED_OUT, REFUSED]) assert.equal(other.mayCarryOn(reply, 0), false);
  });
});
