/**
 * Reading one of many things: its own fault, Google being away for a moment,
 * and a pause Google asks for.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { GoogleTimeoutError, isQuotaRefusal, OwnFaultError, readSurely } from "./google-errors";

const limit = () => Object.assign(new Error("Rate Limit Exceeded"), { status: 429 });
const fault = () => Object.assign(new Error("Backend Error"), { status: 503 });
const refusal = () => Object.assign(new Error("Not Found"), { status: 404 });
const cancelled = () => Object.assign(new Error("This operation was aborted"), { name: "AbortError" });

/**
 * One thing and another: each answers with what is listed, in turn, and the
 * last entry stays. An Error is thrown. What was asked for is kept.
 */
function things(reads: unknown[], others: unknown[] = ["there"]) {
  const asked = { reads: 0, looks: [] as boolean[] };
  const answer = (list: unknown[], n: number) => {
    const made = list[Math.min(n, list.length - 1)];
    const value = typeof made === "function" ? (made as () => unknown)() : made;
    if (value instanceof Error) throw value;
    return value;
  };
  return {
    asked,
    read: async () => answer(reads, asked.reads++),
    other: async (atOnce: boolean) => {
      asked.looks.push(atOnce);
      return answer(others, asked.looks.length - 1);
    },
  };
}
const outcome = async (t: ReturnType<typeof things>, opts?: { impatient?: boolean }) => {
  const result = await readSurely(t.read, t.other, opts).catch((e: unknown) => e);
  const told =
    result instanceof OwnFaultError
      ? `its own (${result.status ?? "no answer"})`
      : result instanceof Error
        ? isQuotaRefusal(result)
          ? "a limit"
          : result.message
        : result;
  return [told, t.asked.reads, t.asked.looks];
};

describe("reading one of many things", () => {
  it("hands over what is read, also after a bad moment", async () => {
    assert.deepEqual(await outcome(things(["x"])), ["x", 1, []]);
    assert.deepEqual(await outcome(things([fault, "x"])), ["x", 2, [false]]);
  });

  it("takes a fault for the thing's own when it is met twice with another thing answered", async () => {
    assert.deepEqual(await outcome(things([fault])), ["its own (503)", 2, [false, false]]);
    // A refusal of the other is an answer too: Google is there.
    assert.deepEqual(await outcome(things([fault], [refusal])), ["its own (503)", 2, [false, false]]);
    // One that sat out its time limit has been asked twice already.
    assert.deepEqual(await outcome(things([new GoogleTimeoutError(30_000)])), ["its own (no answer)", 1, [false]]);
  });

  it("takes it for Google being away when the other thing is not answered either", async () => {
    assert.deepEqual(await outcome(things([fault], [fault])), ["Backend Error", 1, [false]]);
    assert.deepEqual(await outcome(things([fault], ["there", fault])), ["Backend Error", 2, [false, false]]);
  });

  it("passes on a refusal and a cancellation as they are", async () => {
    assert.deepEqual(await outcome(things([refusal])), ["Not Found", 1, []]);
    assert.deepEqual(await outcome(things([cancelled])), ["This operation was aborted", 1, []]);
    assert.deepEqual(await outcome(things([fault], [cancelled])), ["This operation was aborted", 1, [false]]);
  });

  it("passes on a pause Google asks for, without a look at anything else", async () => {
    assert.deepEqual(await outcome(things([limit])), ["a limit", 1, []]);
    assert.deepEqual(await outcome(things([fault, limit])), ["a limit", 2, [false]]);
  });
});

describe("a pause that has been waited out, and is still asked for", () => {
  const carriedOn = { impatient: true };

  it("is taken for the thing's own after four times, the other thing answered at the first asking each time", async () => {
    assert.deepEqual(await outcome(things([limit]), carriedOn), ["its own (429)", 4, [true, true, true, true]]);
  });

  it("is still the pause when the other thing is not answered at once, whichever time", async () => {
    for (let answered = 0; answered < 4; answered++) {
      const others = [...Array.from({ length: answered }, () => "there"), limit];
      assert.deepEqual(
        await outcome(things([limit], others), carriedOn),
        ["a limit", answered + 1, Array.from({ length: answered + 1 }, () => true)]
      );
    }
  });

  it("hands over what is read once Google lets it", async () => {
    assert.deepEqual(await outcome(things([limit, limit, limit, "x"]), carriedOn), ["x", 4, [true, true, true]]);
  });

  it("is counted apart from faults", async () => {
    // Three of the one and one of the other are neither four nor two.
    assert.deepEqual(
      await outcome(things([limit, limit, limit, fault, "x"]), carriedOn),
      ["x", 5, [true, true, true, false]]
    );
    assert.deepEqual(
      await outcome(things([limit, fault, limit, fault]), carriedOn),
      ["its own (503)", 4, [true, false, true, false]]
    );
    assert.deepEqual(
      await outcome(things([fault, limit]), carriedOn),
      ["its own (429)", 5, [false, true, true, true, true]]
    );
  });
});
