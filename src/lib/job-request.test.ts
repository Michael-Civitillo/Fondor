/**
 * One step of a long job: what is waited out, and what ends the job.
 */
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { askForStep, Others, PATIENCE_MS, SIGNED_OUT, waitedOutALimit } from "./job-request";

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
/** Several steps of one job at the same time, each against its own answers. */
async function together(steps: Step[][], opts: Partial<Parameters<typeof askForStep>[1]>) {
  let left = steps.length;
  const replies = steps.map((mine) => {
    let sent = 0;
    return askForStep<string>(async () => mine[Math.min(sent++, mine.length - 1)](), {
      signal: new AbortController().signal,
      ...opts,
    }).finally(() => left--);
  });
  for (let took = 0; left > 0 && took <= 30 * 60_000; took += 100) {
    await settle();
    if (left > 0) mock.timers.tick(100);
  }
  return Promise.all(replies);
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
    assert.deepEqual(all.reply, { ok: false, error: "Rate Limit Exceeded", stop: "unreachable", limited: true });
  });

  it("is not given up on at the try that is told to wait, whatever the look before it found", async () => {
    // Three faults, the others answered, and then Google asks for a pause:
    // the look was about the faults. It used to be given up on there and then.
    const limit: Step = () => json({ success: false, error: "Rate Limit Exceeded", retry: true, limited: true }, 502);
    const askOther = async () => fine();
    const lifted = await run([faulty, faulty, faulty, limit, fine], { others: new Others(), askOther });
    assert.deepEqual([lifted.reply, lifted.sent()], [{ ok: true, data: "x" }, 5]);
    // The same after one fault that took the server ten seconds.
    const slowFault: Step = () => new Promise((resolve) => setTimeout(() => resolve(faulty() as Response), 12_000));
    const after = await run([slowFault, limit, fine], { others: new Others(), askOther });
    assert.deepEqual([after.reply, after.sent()], [{ ok: true, data: "x" }, 3]);
    // Never lifted: waited for to the end of the patience, and only then given up.
    const never = await run([faulty, faulty, faulty, limit], { others: new Others(), askOther });
    assert.deepEqual(
      [never.reply, never.sent()],
      [{ ok: false, error: "Rate Limit Exceeded", stop: null, givenUp: true }, PATIENCE_MS.length + 1]
    );
    // A fault again after the pause is the step's own, with the others answered.
    const again = await run([faulty, faulty, faulty, limit, faulty], { others: new Others(), askOther });
    assert.deepEqual([again.reply, again.sent()], [GIVEN_UP, 6]);
  });

  it("gives up on no more in a row than it may, also with steps side by side", async () => {
    // All four have had their look by the time the first is given up on.
    const others = new Others(3);
    const replies = await together([[faulty], [faulty], [faulty], [faulty]], { others, askOther: async () => fine() });
    const unreachable = { ok: false, error: "Backend Error", stop: "unreachable" };
    assert.deepEqual(replies, [GIVEN_UP, GIVEN_UP, GIVEN_UP, unreachable]);
    assert.equal(others.givenUp, 3);
  });

  it("takes one look that was answered for all the steps that failed before it", async () => {
    // The second fails a little later each time, and has its look after the first.
    let asked = 0;
    const later: Step = () => new Promise((resolve) => setTimeout(() => resolve(faulty() as Response), 300));
    const replies = await together([[faulty], [later]], {
      others: new Others(),
      askOther: async () => (asked++, fine()),
    });
    assert.deepEqual([replies, asked], [[GIVEN_UP, GIVEN_UP], 1]);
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
  const LIMITED_ALL = { ok: false, error: "Rate Limit Exceeded", stop: "unreachable", limited: true };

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

  it("looks at the others before it stops the job, also when the try that used up the time was told nothing", async () => {
    // Told to wait three times, then no answer worth the name: each after a
    // hundred seconds, so the time is up with the others never looked at.
    const pauses = toldToWaitAfter(100_000);
    const lost: Step = () => new Promise((resolve) => setTimeout(() => resolve(faulty() as Response), 100_000));
    const step = (): Step => {
      let n = 0;
      return () => (++n <= 3 ? pauses() : lost());
    };
    const others = new Others();
    const one = await run([step()], { others, each: () => answered(others) });
    assert.deepEqual([one.reply, one.sent()], [GIVEN_UP, 5]);
    // With nobody answered that is the job, after the same one more try.
    const all = await run([step()], { others: new Others(), askOther: async () => faulty() });
    assert.deepEqual([all.reply, all.sent()], [{ ok: false, error: "Backend Error", stop: "unreachable" }, 5]);
    // And with nobody to ask there is nothing to look at: no more tries.
    const none = await run([step()]);
    assert.deepEqual([none.reply, none.sent()], [{ ok: false, error: "Backend Error", stop: "unreachable" }, 4]);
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

describe("a stop for a limit that outlasted the wait", () => {
  const stopOf = async (...steps: Step[]) => (await run(steps)).reply as Awaited<ReturnType<typeof askForStep>>;
  const faulty: Step = () => json({ success: false, error: "Backend Error", retry: true }, 502);

  it("is told from every other stop, and from Google's limit that was not the last word", async () => {
    const limit: Step = () => json({ success: false, error: "Rate Limit Exceeded", retry: true, limited: true }, 502);
    assert.equal(waitedOutALimit(await stopOf(limit)), true);
    // The server's own "busy" is no limit of Google's, and nothing was waited out for these.
    assert.equal(waitedOutALimit(await stopOf(() => json({ success: false, error: "Busy" }, 429))), false);
    assert.equal(waitedOutALimit(await stopOf(offline)), false);
    assert.equal(waitedOutALimit(await stopOf(faulty)), false);
    assert.equal(waitedOutALimit(await stopOf(limit, () => json({ error: "Unauthorized" }, 401))), false);
    assert.equal(waitedOutALimit(await stopOf(() => json({ success: false, error: "No such user" }, 404))), false);
    assert.equal(waitedOutALimit(await stopOf(fine)), false);
    // A limit at first, and then the server gone for good: that is what stopped it.
    assert.equal(waitedOutALimit(await stopOf(limit, limit, offline)), false);
  });

  it("is not one that Google only had the last word of", async () => {
    const limit: Step = () => json({ success: false, error: "Rate Limit Exceeded", retry: true, limited: true }, 502);
    const busy: Step = () => json({ success: false, error: "Busy" }, 429);
    const then = (first: Step, times: number, ...rest: Step[]) => [...Array.from({ length: times }, () => first), ...rest];
    // Four minutes of a server that could not be reached, or of Google's
    // faults, or of the server's own "busy", and then one "slow down": a
    // stop, with the limit for its reason, and nobody has waited for it. It
    // used to count as waited out, and the export then carried on at once,
    // leaving out what Google refused for it.
    for (const before of [offline, faulty, busy]) {
      const stop = await stopOf(...then(before, PATIENCE_MS.length, limit));
      assert.deepEqual(stop, { ok: false, error: "Rate Limit Exceeded", stop: "unreachable" });
      assert.equal(waitedOutALimit(stop), false);
    }
    // Waited for at the last three tries, which is two minutes: not yet half.
    assert.equal(waitedOutALimit(await stopOf(...then(offline, 6, limit))), false);
    // At the last four it is.
    assert.equal(waitedOutALimit(await stopOf(...then(offline, 5, limit))), true);
    // From the first time Google asked, whatever the tries in between were
    // told: a fault, a connection that dropped or the server's own "busy"
    // says nothing of the limit. (Each used to start the count anew: after
    // four minutes of "slow down" with one such try late in between, the
    // limit had not been waited for, and an export with nothing in its file
    // yet was left with "Start export" and the same four minutes.)
    for (const between of [faulty, offline, busy]) {
      assert.equal(waitedOutALimit(await stopOf(...then(limit, 7, between, limit))), true);
      assert.equal(waitedOutALimit(await stopOf(...then(limit, 5, between, limit))), true);
      assert.equal(waitedOutALimit(await stopOf(limit, ...then(between, 7, limit))), true);
      // First asked too late for it, with the same in between.
      assert.equal(waitedOutALimit(await stopOf(...then(between, 6, limit, between, limit))), false);
      // And it is the limit that has to be the last word.
      assert.equal(waitedOutALimit(await stopOf(...then(limit, 8, between))), false);
    }
    // The time the tries themselves took counts, as it does for giving up:
    // told to wait after a hundred seconds each time, it is out of time at
    // the fourth, with seventeen seconds of waits.
    const slow: Step = () => new Promise((resolve) => setTimeout(() => resolve(limit() as Response), 100_000));
    const stopped = await run([slow]);
    assert.deepEqual([waitedOutALimit(stopped.reply as Awaited<ReturnType<typeof askForStep>>), stopped.sent()], [true, 4]);
    // A wait that the connection coming back cut short counts for what it was.
    const target = new EventTarget();
    const g = globalThis as unknown as Record<string, unknown>;
    const had = [g.addEventListener, g.removeEventListener];
    g.addEventListener = target.addEventListener.bind(target);
    g.removeEventListener = target.removeEventListener.bind(target);
    try {
      // Every wait of the last four ends as it begins.
      const cut = await run(then(offline, 5, limit), { each: (ms) => ms > 70_000 && target.dispatchEvent(new Event("online")) });
      assert.deepEqual(cut.reply, { ok: false, error: "Rate Limit Exceeded", stop: "unreachable" });
    } finally {
      [g.addEventListener, g.removeEventListener] = had;
    }
  });
});

describe("whatever the answers", () => {
  /**
   * The rules of a step among others, written down a second time, and held
   * against askForStep for every way that four tries can fail: told to wait
   * or not, at once, after a while, or with the laptop asleep in between.
   */
  type Look = "nobody to ask" | "others answered" | "nobody answered" | "too many given up";
  const PAUSE = { success: false, error: "Rate Limit Exceeded", retry: true, limited: true };
  const FAULT = { success: false, error: "Backend Error", retry: true };
  const BUSY = { success: false, error: "Too many requests" };
  const answer = (body: unknown, status = 502) => ({ status, json: async () => body }) as unknown as Response;
  const after = (ms: number, body: unknown, status?: number) =>
    new Promise<Response>((resolve) => setTimeout(() => resolve(answer(body, status)), ms));
  const asleep = (body: unknown) => (mock.timers.setTime(Date.now() + 8 * 3_600_000), answer(body));
  /**
   * `pause`: told to wait, by Google or by the server for itself ("own").
   * `counts`: what the try adds to the time spent. One slept through counts
   * for three minutes.
   */
  const WAYS: Record<string, { pause: false | "Google" | "own"; counts: number; send: () => Promise<Response> }> = {
    l: { pause: "Google", counts: 1_000, send: () => after(1_000, PAUSE) },
    L: { pause: "Google", counts: 100_000, send: () => after(100_000, PAUSE) },
    b: { pause: "own", counts: 1_000, send: () => after(1_000, BUSY, 429) },
    f: { pause: false, counts: 1_000, send: () => after(1_000, FAULT) },
    F: { pause: false, counts: 100_000, send: () => after(100_000, FAULT) },
    x: { pause: false, counts: 0, send: () => Promise.reject(new TypeError("Failed to fetch")) },
    s: { pause: "Google", counts: 180_000, send: async () => asleep(PAUSE) },
    z: { pause: false, counts: 180_000, send: async () => asleep(FAULT) },
  };
  const way = (ways: string, n: number) => WAYS[ways[Math.min(n, ways.length - 1)]];
  const soon = async () => {
    for (let i = 0; i < 40; i++) await null;
  };

  async function asItDoes(ways: string, look: Look) {
    let sent = 0;
    let done = false;
    const notes: string[] = [];
    const others = look === "nobody to ask" ? undefined : new Others();
    if (others && look === "too many given up") others.givenUp = others.inARow;
    const reply = askForStep<string>(() => way(ways, sent++).send(), {
      signal: new AbortController().signal,
      onWait: (note) => note && notes.push(note),
      others,
      askOther: others && (async () => answer(look === "nobody answered" ? FAULT : { success: true }, 200)),
    }).finally(() => (done = true));
    for (let i = 0; !done && i < 200; i++) {
      await soon();
      if (!done) mock.timers.runAll();
    }
    if (!done) return "never ends";
    const r = await reply;
    const pauses = notes.every((note) => /Trying again in \d+ s…$/.test(note));
    const how = r.ok ? "answered" : r.givenUp ? "given up" : `${r.stop}${r.limited ? " for a limit" : ""}`;
    return `${how} after ${sent}${pauses ? "" : ", with a wait of no length"}`;
  }

  function asItShould(ways: string, look: Look) {
    const canLook = look === "others answered" || look === "nobody answered";
    const last = PATIENCE_MS.length;
    const half = PATIENCE_MS.reduce((sum, ms) => sum + ms, 0) / 2;
    let spent = 0;
    // For how long Google has been asking for a pause, since the first try
    // that was told so. A stop is for a limit when its last try was told so
    // as well, and that is half the patience.
    let paused: number | null = null;
    for (let n = 0; ; n++) {
      const timeIsUp = spent > 6 * 60_000;
      // The others are looked at before a try. Not while it is asked to
      // wait, unless this is the last try there is going to be; and not
      // before the server has had a few tries, or ten seconds, itself.
      const leftOut = canLook && n > 0 && way(ways, n - 1).pause && n !== last && !timeIsUp;
      const looked = canLook && n > 0 && !leftOut && (n >= 3 || spent >= 10_000);
      spent += way(ways, n).counts;
      if (paused !== null) paused += way(ways, n).counts;
      else if (way(ways, n).pause === "Google") paused = 0;
      const outOfTime = n > 0 && spent > 6 * 60_000;
      // Told to wait at this very try, with tries and time left: it waits.
      const toWait = way(ways, n).pause && n !== last && !outOfTime;
      if (looked && look === "others answered" && !toWait) return `given up after ${n + 1}`;
      const forALimit = way(ways, n).pause === "Google" && paused !== null && paused >= half;
      const stopped = `unreachable${forALimit ? " for a limit" : ""} after ${n + 1}`;
      if (n === last) return stopped;
      // Out of time: that is the job, unless nobody has been looked at yet.
      if (outOfTime && !leftOut) return stopped;
      if (paused !== null) paused += PATIENCE_MS[n];
    }
  }

  /** Every way of `length` tries. The server's own "busy" in those of up to three: it is told from Google's by then. */
  function* every(length: number, begun = ""): Generator<string> {
    if (begun.length === length) return void (yield begun);
    for (const one of Object.keys(WAYS)) if (one !== "b" || length < 4) yield* every(length, begun + one);
  }

  for (const look of ["nobody to ask", "others answered", "nobody answered", "too many given up"] as Look[]) {
    it(`a step does what its rules say: ${look}`, async () => {
      const differ: string[] = [];
      for (let length = 1; length <= 4; length++) {
        for (const ways of every(length)) {
          const [does, should] = [await asItDoes(ways, look), asItShould(ways, look)];
          if (does !== should && differ.length < 10) differ.push(`${ways}: ${does}, not ${should}`);
        }
      }
      assert.deepEqual(differ, []);
    });
  }
});
