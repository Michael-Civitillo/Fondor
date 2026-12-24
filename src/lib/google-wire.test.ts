/**
 * The mailbox export with Google at the far end of a real connection, fetched
 * the way a server fetches. What these look at cannot be seen by the other
 * tests of the export, whose stand-in answers with another kind of object:
 * see test-support/wire-google.ts.
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import type http from "node:http";
import { before, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import zlib from "node:zlib";
import { exportMailboxPage } from "./admin-sdk";
import { googleErrorInfo, httpStatusOf, isQuotaRefusal, judgeFailure } from "./google-errors";
import type { Tenant } from "./tenant-types";
import { quickWaits } from "./test-support/fake-google";
import { installWireGoogle, sayError, sayJson, type WireAnswer } from "./test-support/wire-google";

quickWaits();
const { google, tenant: theTenant } = installWireGoogle();
let tenant: Tenant;
before(() => {
  tenant = theTenant();
});

const USER = "alice@example.com";
const LIST = "/gmail/v1/users/me/messages";
/** Rounds before a message is taken for one Gmail won't serve: see readSurely. */
const ROUNDS = 4;

const mail = (id: string, raw = "RnJvbTogYUBiLmMNCg0KaGk") => ({
  id,
  threadId: id,
  internalDate: "1700000000000",
  labelIds: ["INBOX"],
  sizeEstimate: raw.length,
  raw,
});
/** Base64 that does not get smaller when it is compressed. */
const bulk = (bytes: number) => crypto.randomBytes(bytes).toString("base64url");

type Say = (res: http.ServerResponse, id: string) => void;

/** A mailbox of a, b and c. `message` answers when one of them is asked for. */
function mailbox(message: Say): void {
  google.reset((_req, res, url) => {
    if (url.pathname === LIST) {
      return sayJson(res, { messages: ["a", "b", "c"].map((id) => ({ id })), resultSizeEstimate: 3 });
    }
    if (url.pathname.endsWith("/labels")) return sayJson(res, { labels: [] });
    if (url.pathname.startsWith(`${LIST}/`)) return message(res, url.pathname.slice(LIST.length + 1));
    return sayError(res, 404, "Not Found", "notFound");
  });
}
const asked = (id: string) => google.answersTo(`${LIST}/${id}`);

/** How each of these answers ended, once all of them have. */
async function ends(answers: WireAnswer[]): Promise<Array<WireAnswer["ended"]>> {
  // A connection that was closed at the other end is noticed here a moment later.
  for (let i = 0; i < 150 && answers.some((a) => a.ended === null); i++) await sleep(20);
  return answers.map((a) => a.ended);
}

describe("a mailbox export over a real connection", () => {
  it("says what Google said in a refusal, whichever way the answer was read", async () => {
    // The list of messages is read all at once and a message as it comes in.
    // The same refusal of either has to come to the same thing. Read as it
    // came, it used to keep its status and lose every word of Google's.
    const page = "<html><body>Bad gateway</body></html>";
    const answers: Array<[string, (res: http.ServerResponse) => void]> = [
      ["a limit, by status", (res) => sayError(res, 429, "Rate Limit Exceeded", "rateLimitExceeded")],
      ["a limit, by reason alone", (res) => sayError(res, 403, "Too many requests for this user.", "userRateLimitExceeded")],
      ["an allowance used up", (res) => sayError(res, 403, "Daily Limit Exceeded", "dailyLimitExceeded")],
      ["no access", (res) => sayError(res, 403, "Delegation denied for alice@example.com", "forbidden")],
      ["not signed in", (res) => sayError(res, 401, "Invalid Credentials", "authError")],
      ["no mailbox", (res) => sayError(res, 400, "Mail service not enabled", "failedPrecondition")],
      ["no such message", (res) => sayError(res, 404, "Requested entity was not found.", "notFound")],
      ["a fault", (res) => sayError(res, 503, "Backend Error", "backendError")],
      ["a fault with no words", (res) => void res.writeHead(500, { "content-length": 0 }).end()],
      [
        "a proxy's page",
        (res) => void res.writeHead(502, { "content-type": "text/html", "content-length": page.length }).end(page),
      ],
    ];
    const tell = (e: unknown) => ({
      status: httpStatusOf(e),
      message: e instanceof Error ? e.message : String(e),
      judged: judgeFailure(e),
      limit: isQuotaRefusal(e),
      info: googleErrorInfo(e),
    });
    const told = new Map<string, ReturnType<typeof tell>>();
    for (const [name, answer] of answers) {
      // All at once: the list.
      google.reset((_req, res, url) =>
        url.pathname === LIST ? answer(res) : sayError(res, 404, "Not Found", "notFound")
      );
      const usual = tell(await exportMailboxPage(tenant, USER).then(() => assert.fail(name), (e: unknown) => e));
      told.set(name, usual);
      // As it comes: the message, with the others served.
      mailbox((res, id) => (id === "c" ? answer(res) : sayJson(res, mail(id))));
      const outcome = await exportMailboxPage(tenant, USER, { pendingIds: ["c"] }).then(
        (page) => ({ skipped: page.skipped }),
        (e: unknown) => ({ thrown: tell(e) })
      );
      if ("thrown" in outcome) assert.deepEqual(outcome.thrown, usual, name);
      else assert.deepEqual(outcome.skipped, [{ id: "c", error: usual.message }], name);
      // Left out by name when it is the message's own, the export's answer
      // when it is about more than that.
      const own = usual.judged.about === "item" || (usual.judged.about === "moment" && !usual.limit);
      assert.equal("skipped" in outcome, own, name);
    }
    // And the usual way does say it: two that are known by Google's words alone.
    assert.equal(told.get("a limit, by reason alone")?.limit, true);
    assert.deepEqual(
      [told.get("no mailbox")?.judged.about, told.get("no mailbox")?.info.reasons],
      ["access", ["failedprecondition"]]
    );
  });

  for (const gzip of [false, true]) {
    const how = gzip ? "compressed" : "as it is";

    it(`reads a large message whole, sent ${how}`, async () => {
      const large = mail("c", bulk(2 * 1024 * 1024));
      mailbox((res, id) => sayJson(res, id === "c" ? large : mail(id), 200, { gzip }));
      const page = await exportMailboxPage(tenant, USER, { pendingIds: ["a", "c"] });
      assert.deepEqual(page.skipped, []);
      assert.deepEqual(
        page.messages.map((m) => [m.id, m.raw === (m.id === "c" ? large.raw : mail("a").raw)]),
        [
          ["a", true],
          ["c", true],
        ]
      );
    });

    it(`gives back the connection of a look at another message, sent ${how}`, async () => {
      // "c" fails every time. Whether Gmail serves another one is seen from
      // the start of its answer, and the rest is not read. A message larger
      // than a connection can hold unread: the answer ends only when it has
      // been read, or when the reader closes the connection. Left alone, as
      // it was on a server, it stayed open with Google writing into it.
      const piece = crypto.randomBytes(48 * 1024).toString("base64url");
      const endless: Say = (res) => {
        const out = gzip ? zlib.createGzip() : res;
        if (out !== res) out.pipe(res);
        res.writeHead(200, {
          "content-type": "application/json; charset=UTF-8",
          ...(gzip ? { "content-encoding": "gzip" } : {}),
        });
        out.write('{"id":"a","raw":"');
        const more = () => {
          while (!res.destroyed && out.write(piece));
        };
        out.on("drain", more);
        more();
      };
      mailbox((res, id) => {
        if (id === "c") return sayError(res, 500, "Backend Error", "backendError");
        return id === "a" ? endless(res, id) : sayJson(res, mail(id));
      });
      const page = await exportMailboxPage(tenant, USER, { pendingIds: ["c"], served: "a" });
      assert.deepEqual(page.skipped, [{ id: "c", error: "Backend Error" }]);
      assert.deepEqual(await ends(asked("a")), Array.from({ length: ROUNDS }, () => "closed"));
    });
  }

  it("asks again for a message whose answer ends half-way", async () => {
    const whole = JSON.stringify(mail("c", bulk(3000)));
    const half = whole.slice(0, whole.length / 2);
    const json = { "content-type": "application/json; charset=UTF-8" };
    const halves: Array<[string, (res: http.ServerResponse) => void]> = [
      // Ended as an answer should be, with half of what it should hold.
      ["ended properly", (res) => void res.writeHead(200, json).end(half)],
      // The connection gone in the middle of it.
      [
        "cut off",
        (res) => {
          res.writeHead(200, { ...json, "content-length": Buffer.byteLength(whole) });
          res.write(half, () => res.destroy());
        },
      ],
    ];
    for (const [name, cut] of halves) {
      let once = true;
      mailbox((res, id) => {
        if (id !== "c" || !once) return void res.writeHead(200, json).end(id === "c" ? whole : JSON.stringify(mail(id)));
        once = false;
        cut(res);
      });
      const page = await exportMailboxPage(tenant, USER, { pendingIds: ["c"] });
      assert.deepEqual([page.messages.map((m) => m.id), page.skipped, asked("c").length], [["c"], [], 2], name);
    }
  });

  it("leaves a message that stops coming, and closes its connection", async () => {
    mailbox((res, id) => {
      if (id !== "c") return sayJson(res, mail(id));
      res.writeHead(200, { "content-type": "application/json; charset=UTF-8" });
      // And then nothing more.
      res.write('{"id":"c","raw":"RnJvbTog');
    });
    const page = await exportMailboxPage(tenant, USER, { pendingIds: ["c"], served: "a" });
    assert.deepEqual(page.skipped, [{ id: "c", error: "Google did not answer within 45 seconds." }]);
    // Tried once more, and then it is this message: another one is served.
    assert.deepEqual(await ends(asked("c")), ["closed", "closed"]);
  });

  it("does not leave a message for one silence after tries that failed in another way", async () => {
    // A call is given up at its second silence, and also at its first when
    // the tries before it were lost or met a fault. That one silence then
    // counted as two: the message was left out and named, though Gmail
    // served it at the next asking.
    const cut: Say = (res) => void res.destroy();
    const fault: Say = (res) => sayError(res, 500, "Backend Error", "backendError");
    const silence: Say = () => {};
    const tries: Array<[string, Say[]]> = [
      ["the connection lost twice, then silence", [cut, cut, silence]],
      ["a fault five times, then silence", [fault, fault, fault, fault, fault, silence]],
    ];
    for (const [name, first] of tries) {
      let n = 0;
      mailbox((res, id) => {
        if (id !== "c") return sayJson(res, mail(id));
        const how = first[n++];
        return how ? how(res, id) : sayJson(res, mail("c"));
      });
      const page = await exportMailboxPage(tenant, USER, { pendingIds: ["c"], served: "a" });
      assert.deepEqual(
        [page.messages.map((m) => m.id), page.skipped, asked("c").length, asked("a").length],
        [["c"], [], first.length + 1, 1],
        name
      );
    }
    // Two silences are the message's own, in whichever rounds they were:
    // here one in each, after a lost connection.
    let n = 0;
    mailbox((res, id) => {
      if (id !== "c") return sayJson(res, mail(id));
      return n++ % 2 === 0 ? cut(res, id) : silence(res, id);
    });
    const page = await exportMailboxPage(tenant, USER, { pendingIds: ["c"], served: "a" });
    assert.deepEqual(
      [page.skipped, asked("c").length, asked("a").length],
      [[{ id: "c", error: "Google did not answer within 45 seconds." }], 4, 2]
    );
  });
});
