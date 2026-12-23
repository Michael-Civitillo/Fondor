/** An answer that is late begins in time, and is the same document in the end. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { answersInTime } from "./slow-answer";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const quick = { lateAfterMs: 30, spaceEveryMs: 20 };

describe("answersInTime", () => {
  it("passes on an answer that is in time, status and all", async () => {
    const refusal = Response.json({ success: false, error: "no" }, { status: 400 });
    assert.equal(await answersInTime(async () => refusal, quick)(), refusal);
  });

  it("sends spaces until a late answer is there, and then the answer", async () => {
    const answer = { success: true, data: { text: "é".repeat(50_000) } };
    const started = Date.now();
    const handler = answersInTime(async (ms: number) => {
      await sleep(ms);
      return Response.json(answer);
    }, quick);
    const res = await handler(120);
    assert.ok(Date.now() - started < 100, "the beginning did not wait for the end");
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.match(text, /^ {3,}\{/);
    assert.deepEqual(JSON.parse(text), answer);
  });

  it("tells a late refusal in the body", async () => {
    const res = await answersInTime(async () => {
      await sleep(60);
      return Response.json({ success: false, error: "Backend Error", retry: true }, { status: 503 });
    }, quick)();
    assert.deepEqual(await res.json(), { success: false, error: "Backend Error", retry: true });
  });

  it("lets go of the answer when the reader goes away", async () => {
    let released = 0;
    const res = await answersInTime(async () => {
      await sleep(50);
      const body = new ReadableStream<Uint8Array>({
        pull: (c) => c.enqueue(new Uint8Array(10)),
        cancel: () => void released++,
      });
      return new Response(body);
    }, quick)();
    const reader = res.body!.getReader();
    for (let got = 0; got < 30; ) got += (await reader.read()).value!.length;
    await reader.cancel();
    await sleep(20);
    assert.equal(released, 1);
  });
});
