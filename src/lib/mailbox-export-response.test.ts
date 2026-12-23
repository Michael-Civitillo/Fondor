/**
 * A streamed export page is the same JSON document a single-piece answer
 * would be, and lets go of each message as it is written.
 */
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type { MailboxExportPage } from "./admin-sdk";
import { exportPagePieces, exportPageResponse } from "./mailbox-export-response";

const base64url = (chars: number, seed: number) => {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  let out = "";
  for (let i = 0; i < chars; i++) out += alphabet[(i * 7 + seed) % alphabet.length];
  return out;
};

function page(rawSizes: number[], extra: Partial<MailboxExportPage> = {}): MailboxExportPage {
  return {
    user: "alice@example.com",
    messages: rawSizes.map((size, i) => ({
      id: `m${i}`,
      threadId: `t${i}`,
      internalDate: String(1_700_000_000_000 + i),
      labelIds: ["INBOX", 'Label "quoted" \\ name'],
      sizeEstimate: size,
      raw: base64url(size, i),
    })),
    skipped: [{ id: "gone", error: 'Not found: "gone"' }],
    nextPageToken: "next",
    resultSizeEstimate: 1234,
    pendingIds: ["p1", "p2"],
    ...extra,
  };
}

const copy = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

describe("the mailbox export page response", () => {
  it("answers a small page in one piece", async () => {
    const small = page([10, 20]);
    const expected = copy(small);
    const res = exportPageResponse(small);
    assert.equal(res.headers.get("content-type"), "application/json");
    assert.deepEqual(await res.json(), { success: true, data: expected });
    // Not consumed: nothing was streamed out of it.
    assert.equal(small.messages.length, 2);
  });

  it("streams a large page as the same JSON document", async () => {
    // Sizes on, over and under the slice boundary, and a message with nothing in it.
    const large = page([1024 * 1024, 1024 * 1024 + 1, 3 * 1024 * 1024 - 5, 0, 17], {
      labels: [{ id: "INBOX", name: "INBOX", type: "system" }],
      aborted: true,
    });
    const expected = copy(large);
    const res = exportPageResponse(large);
    assert.equal(res.headers.get("content-type"), "application/json");
    assert.deepEqual(await res.json(), { success: true, data: expected });
  });

  it("lets go of each message as it is written", () => {
    const large = page([600_000, 600_000, 600_000]);
    const pieces = exportPagePieces(large);
    pieces.next(); // the envelope
    pieces.next(); // the first message's opening
    assert.equal(large.messages[0], undefined);
    assert.notEqual(large.messages[1], undefined);
    for (const piece of pieces) void piece;
    assert.equal(large.messages.length, 0);
  });

  it("escapes raw data that is not base64 rather than writing it as it stands", async () => {
    const odd = page([300_000]);
    odd.messages[0].raw = `${odd.messages[0].raw}"},{"injected":"\n\u2028`;
    const expected = copy(odd);
    const res = exportPageResponse(odd);
    assert.deepEqual(await res.json(), { success: true, data: expected });
  });

  it("drops what was not sent when the reader goes away", async () => {
    const large = page([2 * 1024 * 1024, 2 * 1024 * 1024]);
    const res = exportPageResponse(large);
    const reader = res.body!.getReader();
    await reader.read();
    await reader.cancel();
    assert.equal(large.messages.length, 0);
  });

  it("writes a page with no messages as valid JSON", async () => {
    const pieces = [...exportPagePieces(page([]))].join("");
    assert.deepEqual(JSON.parse(pieces), { success: true, data: copy(page([])) });
  });
});

describe("what a page holds is given up once", () => {
  const big = () =>
    ({ messages: [{ id: "m", raw: "A".repeat(3 * 1024 * 1024) }], nextPageToken: null }) as unknown as Parameters<typeof exportPageResponse>[0];

  it("only when the last piece has been taken", async () => {
    let given = 0;
    const res = exportPageResponse(big(), () => given++);
    const reader = res.body!.getReader();
    await reader.read();
    assert.equal(given, 0, "the page is still being sent");
    while (!(await reader.read()).done);
    assert.equal(given, 1);
  });

  it("at once for a small page, and when the reader leaves", async () => {
    let given = 0;
    exportPageResponse({ messages: [] } as unknown as Parameters<typeof exportPageResponse>[0], () => given++);
    assert.equal(given, 1);
    const reader = exportPageResponse(big(), () => given++).body!.getReader();
    await reader.read();
    await reader.cancel();
    assert.equal(given, 2);
  });

  it("when the reader has stopped reading for two minutes", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      let given = 0;
      const reader = exportPageResponse(big(), () => given++).body!.getReader();
      await reader.read();
      mock.timers.tick(119_000);
      assert.equal(given, 0);
      mock.timers.tick(2_000);
      assert.equal(given, 1);
      await assert.rejects(async () => {
        while (!(await reader.read()).done);
      }, /not read in time/);
    } finally {
      mock.timers.reset();
    }
  });
});
