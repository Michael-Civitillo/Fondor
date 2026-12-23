/**
 * One step of a long job: what is waited out, and what ends the job.
 */
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { askForStep, PATIENCE_MS, SIGNED_OUT } from "./job-request";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const settle = async () => {
  for (let i = 0; i < 10; i++) await new Promise<void>((resolve) => setImmediate(resolve));
};
type Step = () => Response | Promise<Response>;

/** Run one step against these answers (the last one stays), letting time pass. */
async function run(steps: Step[], opts: { forMs?: number; signal?: AbortSignal } = {}) {
  let sent = 0;
  const notes: string[] = [];
  let done = false;
  const reply = askForStep<string>(async () => steps[Math.min(sent++, steps.length - 1)](), {
    signal: opts.signal ?? new AbortController().signal,
    onWait: (note) => note && notes.push(note),
  }).finally(() => (done = true));
  reply.catch(() => {});
  for (let t = 0; !done && t <= (opts.forMs ?? 10 * 60_000); t += 1_000) {
    await settle();
    mock.timers.tick(1_000);
  }
  await settle();
  return { reply: done ? await reply.catch((e) => e as Error) : null, sent: () => sent, notes };
}
const fine: Step = () => json({ success: true, data: "x" });
const offline: Step = () => Promise.reject(new TypeError("Failed to fetch"));

beforeEach(() => mock.timers.enable({ apis: ["setTimeout"] }));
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
