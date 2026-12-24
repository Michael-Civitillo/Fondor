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
 * last entry stays. An Error is thrown. How often each was asked is kept.
 */
function things(reads: unknown[], others: unknown[] = ["there"]) {
  const asked = { reads: 0, looks: 0 };
  const answer = (list: unknown[], n: number) => {
    const made = list[Math.min(n, list.length - 1)];
    const value = typeof made === "function" ? (made as () => unknown)() : made;
    if (value instanceof Error) throw value;
    return value;
  };
  return {
    asked,
    read: async () => answer(reads, asked.reads++),
    other: async () => answer(others, asked.looks++),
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
    assert.deepEqual(await outcome(things(["x"])), ["x", 1, 0]);
    assert.deepEqual(await outcome(things([fault, "x"])), ["x", 2, 1]);
    assert.deepEqual(await outcome(things([fault, fault, fault, "x"])), ["x", 4, 3]);
  });

  it("takes a fault for the thing's own when it is met four times running, another thing served each time", async () => {
    assert.deepEqual(await outcome(things([fault])), ["its own (503)", 4, 4]);
    // One that sat out its time limit has been asked twice already.
    assert.deepEqual(await outcome(things([new GoogleTimeoutError(30_000)])), ["its own (no answer)", 1, 1]);
    assert.deepEqual(await outcome(things([fault, new GoogleTimeoutError(30_000)])), ["its own (no answer)", 2, 2]);
  });

  it("takes it for Google being away when the other thing is not answered, whichever time", async () => {
    for (let answered = 0; answered < 4; answered++) {
      const others = [...Array.from({ length: answered }, () => "there"), fault];
      assert.deepEqual(await outcome(things([fault], others)), ["Backend Error", answered + 1, answered + 1]);
    }
    assert.deepEqual(
      await outcome(things([new GoogleTimeoutError(30_000)], [fault])),
      ["Google did not answer within 30 seconds.", 1, 1]
    );
  });

  it("does not take a refusal of the other thing for it being served", async () => {
    // Google is there, and that is all it shows: not that it gives out what is asked for.
    assert.deepEqual(await outcome(things([fault], [refusal])), ["Backend Error", 1, 1]);
    assert.deepEqual(await outcome(things([fault], ["there", "there", "there", refusal])), ["Backend Error", 4, 4]);
  });

  it("passes on a refusal and a cancellation as they are", async () => {
    assert.deepEqual(await outcome(things([refusal])), ["Not Found", 1, 0]);
    assert.deepEqual(await outcome(things([cancelled])), ["This operation was aborted", 1, 0]);
    assert.deepEqual(await outcome(things([fault], [cancelled])), ["This operation was aborted", 1, 1]);
    assert.deepEqual(await outcome(things([fault, refusal])), ["Not Found", 2, 1]);
  });

  it("passes on a pause Google asks for, without a look at anything else", async () => {
    assert.deepEqual(await outcome(things([limit])), ["a limit", 1, 0]);
    assert.deepEqual(await outcome(things([fault, limit])), ["a limit", 2, 1]);
  });
});

describe("a pause that has been waited out, and is still asked for", () => {
  const carriedOn = { impatient: true };

  it("is taken for the thing's own after four times running, the other thing served each time", async () => {
    assert.deepEqual(await outcome(things([limit]), carriedOn), ["its own (429)", 4, 4]);
  });

  it("is still the pause when the other thing is not served, whichever time", async () => {
    for (let answered = 0; answered < 4; answered++) {
      const others = [...Array.from({ length: answered }, () => "there"), limit];
      assert.deepEqual(await outcome(things([limit], others), carriedOn), ["a limit", answered + 1, answered + 1]);
    }
  });

  it("hands over what is read once Google lets it", async () => {
    assert.deepEqual(await outcome(things([limit, limit, limit, "x"]), carriedOn), ["x", 4, 3]);
  });

  it("is counted together with faults: four times running is four", async () => {
    assert.deepEqual(await outcome(things([limit, limit, limit, fault]), carriedOn), ["its own (503)", 4, 4]);
    assert.deepEqual(await outcome(things([limit, fault, limit, fault]), carriedOn), ["its own (503)", 4, 4]);
    assert.deepEqual(await outcome(things([fault, limit]), carriedOn), ["its own (429)", 4, 4]);
    assert.deepEqual(await outcome(things([fault, limit, fault, "x"]), carriedOn), ["x", 4, 3]);
  });
});

describe("trouble at Google that lets some calls through", () => {
  /** The same numbers every run. */
  function dice(seed: number) {
    return () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  /**
   * Things with nothing wrong with them, read while every call to Google
   * fails `rate` of the time, whichever thing it is for. A read is tried six
   * times, as the callers do. Returns how many of `count` were blamed.
   */
  async function blamed(rate: number, make: () => Error, count: number, opts?: { impatient?: boolean }) {
    const roll = dice(20260501);
    const call = () => {
      if (roll() < rate) throw make();
    };
    const read = async () => {
      for (let tries = 1; ; tries++) {
        try {
          return call();
        } catch (e) {
          if (tries === 6) throw e;
        }
      }
    };
    let own = 0;
    for (let i = 0; i < count; i++) {
      const result = await readSurely(read, async () => call(), opts).catch((e: unknown) => e);
      if (result instanceof OwnFaultError) own++;
    }
    return own;
  }

  it("hardly ever blames a thing for it: faults", async () => {
    // Twice running, with the other thing asked until it answered, blamed
    // one in sixteen of these. Now: fewer than one in ten thousand.
    assert.ok((await blamed(0.9, fault, 20_000)) <= 2);
    assert.ok((await blamed(0.95, fault, 20_000)) <= 2);
    assert.ok((await blamed(0.5, fault, 20_000)) <= 2);
  });

  it("hardly ever blames a thing for it: a limit that was waited out", async () => {
    assert.ok((await blamed(0.9, limit, 20_000, { impatient: true })) <= 2);
    assert.ok((await blamed(0.95, limit, 20_000, { impatient: true })) <= 2);
  });
});
