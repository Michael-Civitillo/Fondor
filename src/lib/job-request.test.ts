/**
 * One step of a long job: what is waited out, and what ends the job.
 */
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { askForStep, Others, PATIENCE_MS, SIGNED_OUT } from "./job-request";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const settle = async () => {
  for (let i = 0; i < 10; i++) await new Promise<void>((resolve) => setImmediate(resolve));
};
type Step = () => Response | Promise<Response>;

/** Run one step against these answers (the last one stays), letting time pass. */
async function run(
  steps: Step[],
  opts: { forMs?: number } & Partial<Parameters<typeof askForStep>[1]> & { each?: (ms: number) => void } = {}
) {
  let sent = 0;
  const notes: string[] = [];
  let done = false;
  const reply = askForStep<string>(async () => steps[Math.min(sent++, steps.length - 1)](), {
    signal: opts.signal ?? new AbortController().signal,
    onWait: (note) => note && notes.push(note),
    others: opts.others,
    askOther: opts.askOther,
  }).finally(() => (done = true));
  reply.catch(() => {});
  let took = 0;
  for (; !done && took <= (opts.forMs ?? 30 * 60_000); took += 1_000) {
    await settle();
    opts.each?.(took);
    await settle();
    if (!done) mock.timers.tick(1_000);
  }
  await settle();
  return { reply: done ? await reply.catch((e) => e as Error) : null, sent: () => sent, notes, seconds: took / 1000 };
}
const fine: Step = () => json({ success: true, data: "x" });
const offline: Step = () => Promise.reject(new TypeError("Failed to fetch"));

beforeEach(() => mock.timers.enable({ apis: ["setTimeout", "Date"] }));
afterEach(() => mock.timers.reset());

describe("askForStep", () => {
  it("waits out a lost connection, a busy server, a pause Google asks for and a proxy's error page", async () => {
    const r = await run([
      offline,
      () => json({ success: false, error: "Another mailbox export is already running" }, 429),
      () => json({ success: false, error: "Rate limit exceeded", retry: true }, 502),
      () => new Response("<html>Bad gateway</html>", { status: 502 }),
      fine,
    ]);
    assert.deepEqual(r.reply, { ok: true, data: "x" });
    assert.equal(r.sent(), 5);
    assert.match(r.notes[0], /^Could not reach the server\. Trying again in 2 s…$/);
    assert.match(r.notes[1], /already running\. Trying again in 5 s/);
  });

  it("takes a refusal for the answer it is, at once", async () => {
    const r = await run([() => json({ success: false, error: "No such user" }, 404)]);
    assert.deepEqual(r.reply, { ok: false, error: "No such user", stop: null });
    assert.equal(r.sent(), 1);
  });

  it("stops at once when the session has ended", async () => {
    const r = await run([() => json({ error: "Unauthorized" }, 401)]);
    assert.deepEqual(r.reply, { ok: false, error: SIGNED_OUT, stop: "signed-out" });
    assert.equal(r.sent(), 1);
  });

  it("gives up after a few minutes, and says why", async () => {
    const r = await run([offline]);
    assert.deepEqual(r.reply, { ok: false, error: "Could not reach the server.", stop: "unreachable" });
    assert.equal(r.sent(), PATIENCE_MS.length + 1);
  });

  it("ends as soon as it is cancelled, also while it waits", async () => {
    const ac = new AbortController();
    const reply = askForStep(offline as () => Promise<Response>, { signal: ac.signal });
    await settle();
    ac.abort();
    await assert.rejects(reply, { name: "AbortError" });
  });
});

describe("a step that is never answered, among others that have nothing to do with it", () => {
  const faulty: Step = () => json({ success: false, error: "Backend Error", retry: true }, 502);
  const GIVEN_UP = { ok: false, error: "Backend Error", stop: null, givenUp: true };
  const answered = (others: Others) => (others.answeredAt = Date.now());

  it("is given up on within half a minute while the others are answered", async () => {
    const others = new Others();
    const r = await run([faulty], { others, each: () => answered(others) });
    assert.deepEqual(r.reply, GIVEN_UP);
    assert.equal(r.sent(), 4);
    assert.ok(r.seconds < 30, `${r.seconds} s`);
  });

  it("is told from everything being away by asking for one of the others", async () => {
    // Nobody else is at work: the first, the last, or the only one left.
    const asked: number[] = [];
    const r = await run([faulty], { others: new Others(), askOther: async (nth) => (asked.push(nth), fine()) });
    assert.deepEqual([r.reply, asked], [GIVEN_UP, [3]]);

    // The next one is no better, and the one after that is.
    const two = await run([faulty], { others: new Others(), askOther: async (nth) => (nth < 5 ? faulty() : fine()) });
    assert.deepEqual([two.reply, two.sent()], [GIVEN_UP, 6]);
  });

  it("is waited for, and stops the job, when nobody is answered", async () => {
    for (const askOther of [async () => faulty(), async () => offline(), () => null, undefined]) {
      const others = new Others();
      // Answered until just before, which says nothing about now.
      answered(others);
      const r = await run([faulty], { others, askOther });
      assert.deepEqual(r.reply, { ok: false, error: "Backend Error", stop: "unreachable" });
      assert.equal(r.sent(), PATIENCE_MS.length + 1);
    }
  });

  it("is not blamed for an outage that ends while it waits", async () => {
    const others = new Others();
    const start = Date.now();
    const isBack = () => Date.now() - start > 40_000;
    const r = await run([() => (isBack() ? fine() : faulty())], {
      others,
      askOther: async () => (isBack() ? fine() : faulty()),
      each: () => isBack() && answered(others),
    });
    assert.deepEqual(r.reply, { ok: true, data: "x" });
  });

  it("stops a job that changes things once a few in a row went that way", async () => {
    const others = new Others(3);
    const askOther = async () => fine();
    for (let i = 0; i < 3; i++) assert.deepEqual((await run([faulty], { others, askOther })).reply, GIVEN_UP);
    const fourth = await run([faulty], { others, askOther });
    assert.deepEqual(fourth.reply, { ok: false, error: "Backend Error", stop: "unreachable" });
    // One that goes through shows that it can be done.
    await run([fine], { others });
    assert.deepEqual((await run([faulty], { others, askOther })).reply, GIVEN_UP);
  });

  it("stops any job once several in a row went that way, whatever the look at another says", async () => {
    // The look asks for something small, which a fault may spare.
    const others = new Others();
    const askOther = async () => fine();
    for (let i = 0; i < 5; i++) assert.deepEqual((await run([faulty], { others, askOther })).reply, GIVEN_UP);
    const sixth = await run([faulty], { others, askOther });
    assert.deepEqual(sixth.reply, { ok: false, error: "Backend Error", stop: "unreachable" });
  });

  it("waits out a pause Google asks for, and is not given up on while there is patience", async () => {
    const limit: Step = () => json({ success: false, error: "Rate Limit Exceeded", retry: true, limited: true }, 502);
    const busy: Step = () => json({ success: false, error: "Too many requests" }, 429);
    for (const pause of [limit, busy]) {
      // Lifted after a minute and a half, with everybody else answered all along.
      const others = new Others();
      const start = Date.now();
      const r = await run([() => (Date.now() - start > 90_000 ? fine() : pause())], { others, each: () => answered(others) });
      assert.deepEqual(r.reply, { ok: true, data: "x" });
    }
    // Never lifted for this one: given up on at the end of the patience, and the job goes on.
    const others = new Others();
    const never = await run([limit], { others, each: () => answered(others) });
    assert.deepEqual(never.reply, { ok: false, error: "Rate Limit Exceeded", stop: null, givenUp: true });
    assert.equal(never.sent(), PATIENCE_MS.length + 1);
    // And for everybody: that stops the job.
    const all = await run([limit], { others: new Others(), askOther: async () => limit() });
    assert.deepEqual(all.reply, { ok: false, error: "Rate Limit Exceeded", stop: "unreachable" });
  });

  /** Told to wait, after `ms` each time; the last entry stays. */
  const toldToWaitAfter = (...ms: number[]): Step => {
    let n = 0;
    return () =>
      new Promise((resolve) =>
        setTimeout(
          () => resolve(json({ success: false, error: "Rate Limit Exceeded", retry: true, limited: true }, 502)),
          ms[Math.min(n++, ms.length - 1)]
        )
      );
  };
  const LIMITED_ALONE = { ok: false, error: "Rate Limit Exceeded", stop: null, givenUp: true };
  const LIMITED_ALL = { ok: false, error: "Rate Limit Exceeded", stop: "unreachable" };

  it("gives up on one step, not on the job, when a pause for it outlasts the time and not the tries", async () => {
    // Every try takes most of a minute to be told to wait: the time is up
    // before the tries are. Who else is answered is looked at before one more.
    const others = new Others();
    const one = await run([toldToWaitAfter(50_000)], { others, each: () => answered(others) });
    assert.deepEqual(one.reply, LIMITED_ALONE);
    assert.ok(one.sent() <= PATIENCE_MS.length + 1, `${one.sent()} tries`);
    // The same when the try that uses up the time is longer than the ones before it.
    const uneven = new Others();
    const longer = await run([toldToWaitAfter(50_000, 50_000, 50_000, 50_000, 50_000, 50_000, 61_000)], {
      others: uneven,
      each: () => answered(uneven),
    });
    assert.deepEqual([longer.reply, longer.sent()], [LIMITED_ALONE, 8]);
    // One more try once the time is up, and no more than that.
    const slow = new Others();
    const few = await run([toldToWaitAfter(100_000)], { others: slow, each: () => answered(slow) });
    assert.deepEqual([few.reply, few.sent()], [LIMITED_ALONE, 5]);
    // With nobody answered it stops the job, as it did.
    const all = await run([toldToWaitAfter(50_000)], { others: new Others(), askOther: async () => toldToWaitAfter(0)() });
    assert.deepEqual(all.reply, LIMITED_ALL);
    assert.ok(all.sent() <= PATIENCE_MS.length + 1, `${all.sent()} tries`);
    // And with nobody to ask.
    const none = await run([toldToWaitAfter(50_000)]);
    assert.deepEqual(none.reply, LIMITED_ALL);
  });

  it("does not take one long try for the last of the patience", async () => {
    // Two quick ones, one the laptop slept through, then quick ones again.
    const quick = toldToWaitAfter(10_000);
    const sleptThrough: Step = () => {
      mock.timers.setTime(Date.now() + 8 * 3_600_000);
      return json({ success: false, error: "Rate Limit Exceeded", retry: true, limited: true }, 502);
    };
    // The limit lifts at the sixth, with most of the patience still there.
    let sent = 0;
    const others = new Others();
    const r = await run([() => (++sent === 3 ? sleptThrough() : sent >= 6 ? fine() : quick())], {
      others,
      each: () => answered(others),
    });
    assert.deepEqual([r.reply, r.sent()], [{ ok: true, data: "x" }, 6]);
    // Never lifted: given up on at the end of the patience, not after the long one.
    sent = 0;
    const never = new Others();
    const all = await run([() => (++sent === 3 ? sleptThrough() : quick())], {
      others: never,
      each: () => answered(never),
    });
    assert.deepEqual([all.reply, all.sent()], [LIMITED_ALONE, PATIENCE_MS.length + 1]);
  });

  it("leaves nothing listening once a wait is over", async () => {
    // A browser's window: there is none here, so these two stand in for it.
    const page = globalThis as unknown as Record<"addEventListener" | "removeEventListener", unknown>;
    const before = { add: page.addEventListener, remove: page.removeEventListener };
    const listening = new Set<unknown>();
    let added = 0;
    page.addEventListener = (type: string, fn: unknown) => {
      if (type !== "online") return;
      added++;
      listening.add(fn);
    };
    page.removeEventListener = (type: string, fn: unknown) => {
      if (type === "online") listening.delete(fn);
    };
    try {
      const r = await run([offline, offline, offline, fine]);
      assert.deepEqual(r.reply, { ok: true, data: "x" });
      assert.equal(added, 3);
      assert.equal(listening.size, 0);
    } finally {
      page.addEventListener = before.add;
      page.removeEventListener = before.remove;
    }
  });

  it("does not count the time a laptop slept through a try", async () => {
    // In flight when the lid closed; seven minutes later the request fails,
    // and so does the next, two seconds on, before the connection is back.
    const asleep: Step = () => {
      mock.timers.setTime(Date.now() + 7 * 60_000);
      return offline();
    };
    const r = await run([asleep, offline, fine]);
    assert.deepEqual([r.reply, r.sent()], [{ ok: true, data: "x" }, 3]);
    // Among others, which are as unreachable until the connection is back.
    let tries = 0;
    const step: Step = () => (++tries === 1 ? asleep() : tries === 2 ? offline() : fine());
    const one = await run([step], { others: new Others(), askOther: async () => (tries >= 2 ? fine() : offline()) });
    assert.deepEqual([one.reply, tries], [{ ok: true, data: "x" }, 3]);
  });

  it("is not asked for many times when it takes minutes to fail", async () => {
    // The server has tried for ten seconds each time.
    const steady: Step = () => new Promise((resolve) => setTimeout(() => resolve(faulty() as Response), 10_000));
    const twice = await run([steady], { others: new Others(), askOther: async () => fine() });
    assert.deepEqual([twice.reply, twice.sent()], [GIVEN_UP, 2]);
    // Behind a proxy that cuts a long answer off, or with a message that hangs.
    const slow: Step = () => new Promise((resolve) => setTimeout(() => resolve(faulty() as Response), 120_000));
    const alone = await run([slow], { others: new Others(), askOther: async () => fine() });
    assert.deepEqual([alone.reply, alone.sent()], [GIVEN_UP, 2]);
    const away = await run([slow]);
    assert.deepEqual(away.reply, { ok: false, error: "Backend Error", stop: "unreachable" });
    assert.ok(away.seconds < 9 * 60, `${away.seconds} s`);
  });
});
