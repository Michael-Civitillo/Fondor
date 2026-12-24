/**
 * Asking Open Admin's own server for one step of a long job: an export, a
 * scan of every user.
 *
 * Such a job makes thousands of requests over minutes or hours, and somewhere
 * along the way a laptop sleeps, a connection drops, or Google asks for a
 * pause. Taking the first refused request for an answer ended the job there,
 * or, worse, put down every step after it as failed in a matter of seconds.
 *
 * So a step waits out what passes by itself. What does not pass by itself
 * comes back as a reason to stop, with the rest of the job still to do. And
 * when it is only this one step that never gets an answer (one person's Drive,
 * say), it is given up on and the job goes on: see Others. A page lets such a
 * step be asked for again later, where it can.
 *
 * For requests that are safe to repeat only.
 */

/** Waits before a step is asked for again: a little over four minutes in all. */
export const PATIENCE_MS: readonly number[] = [
  2_000, 5_000, 10_000, 20_000, 30_000, 60_000, 60_000, 60_000,
];

/**
 * A step whose tries have taken this long is not asked for again: one that
 * itself takes minutes to fail is not tried that many times.
 */
const GIVE_UP_AFTER_MS = 6 * 60_000;
/**
 * The most that one try counts for. A laptop that slept through one has not
 * been trying all that time.
 */
const ONE_TRY_MS = 3 * 60_000;

/**
 * Tries after which the others are looked at, or fewer when they took this
 * long: the server has asked Google a few times itself by then.
 */
const LOOK_AFTER_TRIES = 3;
const LOOK_AFTER_MS = 10_000;

/**
 * What the steps of a job know of each other, when they have nothing to do
 * with each other: one person's Drive and the next one's. One object for the
 * whole job.
 */
export class Others {
  /** When a step was last answered. */
  answeredAt = -Infinity;
  /** Steps given up on since then. */
  givenUp = 0;
  /**
   * How many may be given up on in a row. That many with none answered in
   * between is no longer about single steps, whatever the look at another one
   * says: that asks for something small, which a fault may spare. Fewer for a
   * job that changes things, where only reading can be tried out.
   */
  constructor(readonly inARow = 5) {}
}

export type JobReply<T> =
  | { ok: true; data: T }
  | {
      ok: false;
      error: string;
      /**
       * It was never answered, while others were: whether it was done is not
       * known. Without this, it was refused.
       */
      givenUp?: true;
      /**
       * null: this one step was refused, and the next may be fine.
       * "signed-out": nothing more until somebody signs in again.
       * "unreachable": the server, or Google behind it, has not been usable
       * for as long as it makes sense to wait.
       */
      stop: null | "signed-out" | "unreachable";
      /**
       * With "unreachable": Google itself asked for a pause at the last
       * try, and had first asked at least half of all the time there is to
       * wait before. A limit has then been waited for as long as it makes
       * sense to.
       */
      limited?: true;
    };

/**
 * Whether a job stopped because Google asked it to wait for longer than it
 * waits. Not for a server that could not be reached, a session that ended,
 * or the server's own "busy": nothing was waited out then. And not for a
 * pause that Google asked for at the last try alone, after minutes of
 * something else: nobody has waited for that one yet.
 */
export const waitedOutALimit = (reply: JobReply<unknown>): boolean =>
  !reply.ok && reply.stop === "unreachable" && reply.limited === true;

/** `text` with exactly one full stop at the end, however it arrived. */
export const sentence = (text: string) => `${text.replace(/[.\s]+$/, "")}.`;

/** For a change that was sent off and never answered. */
export const MAY_BE_DONE =
  "No answer came back from the server, so this may or may not have been done. Check before trying again.";

export const SIGNED_OUT =
  "Your session has ended. Sign in again in another tab, then come back here and carry on.";

/** Wait, unless `signal` ends it, or the connection comes back sooner. */
export function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", aborted);
      globalThis.removeEventListener?.("online", finished);
    };
    const aborted = () => {
      done();
      reject(new DOMException("Aborted", "AbortError"));
    };
    const finished = () => {
      done();
      resolve();
    };
    const timer = setTimeout(finished, ms);
    signal.addEventListener("abort", aborted, { once: true });
    globalThis.addEventListener?.("online", finished, { once: true });
  });
}

/**
 * Send one step until it is answered or there is no point in going on. Throws
 * only when `signal` was aborted.
 *
 * `onWait` is told why it is waiting and until when, and null once it goes on.
 */
export async function askForStep<T>(
  send: () => Promise<Response>,
  opts: {
    signal: AbortSignal;
    /**
     * For a step that changes something: once it has been answered, the answer
     * counts, also when `signal` was aborted in the meantime.
     */
    keepAnswer?: boolean;
    onWait?: (note: string | null) => void;
    patience?: readonly number[];
    /** For a job whose steps don't depend on each other. */
    others?: Others;
    /**
     * Ask for one of the other steps, only to see whether it is answered: it
     * must not change anything. `nth` counts up, so that it can be another one
     * each time. Null when there is none.
     */
    askOther?: (nth: number) => Promise<Response> | null;
  }
): Promise<JobReply<T>> {
  const patience = opts.patience ?? PATIENCE_MS;
  const { others } = opts;
  let failedAt = 0;
  // How long the tries themselves took: not the waits between them, and not
  // the hours a laptop was asleep.
  let spent = 0;
  // The last answer asked for a pause.
  let limited = false;
  // And it was Google that asked, not the server for itself (see errorResponse).
  let byGoogle = false;
  // For how long Google has been asking for a pause: from the first try that
  // was told so, over the waits and the tries since, counted as `spent`
  // counts them. Whatever those tries were told: a connection that dropped
  // in between, a fault, or the server's own "busy" says nothing of the
  // limit, and an answer ends the step. (Set back at each of those, a limit
  // that had been waited for through four minutes and nine tries counted as
  // not waited for when one try in between got no answer.) Null until Google
  // has asked.
  let pausedFor: number | null = null;
  const waitedOutAfter = patience.reduce((sum, ms) => sum + ms, 0) / 2;
  // The look at the others was left out before this try, as it was asked to wait.
  let unlooked = false;
  // The time is up with that look still left out: one more try, after it.
  let closing = false;

  /** Whether others are being answered while this one is not. */
  const othersAreFine = async (tries: number): Promise<boolean> => {
    unlooked = false;
    if (!others || others.givenUp >= others.inARow) return false;
    // Asked to wait: then that is what there is to do, for as long as there
    // is patience. Only before the last try does it matter who else is answered.
    if (limited && !closing && tries < patience.length) {
      unlooked = true;
      return false;
    }
    if (tries < LOOK_AFTER_TRIES && spent < LOOK_AFTER_MS) return false;
    if (others.answeredAt > failedAt) return true;
    try {
      const res = await opts.askOther?.(tries);
      const body = await res?.json().catch(() => null);
      if (body?.success !== true) return false;
      others.answeredAt = Date.now();
      return true;
    } catch (e) {
      if (opts.signal.aborted) throw e;
      return false;
    }
  };

  for (let tries = 0; ; tries++) {
    // Looked at before it is asked for again. An answer to somebody else that
    // came before this failed the last time may be from before everything
    // went, and one that comes while this is on its way from after it is back.
    const alone = tries > 0 && (await othersAreFine(tries));
    let error: string;
    const sentAt = Date.now();
    limited = false;
    byGoogle = false;
    try {
      const res = await send();
      // Only the gate in front of the server answers this: a refusal by
      // Google never comes through as one.
      if (res.status === 401) return { ok: false, error: SIGNED_OUT, stop: "signed-out" };
      const body = await res.json().catch(() => null);
      if (opts.signal.aborted && !opts.keepAnswer) {
        throw new DOMException("Aborted", "AbortError");
      }
      if (body?.success) {
        if (others) {
          others.answeredAt = Date.now();
          others.givenUp = 0;
        }
        return { ok: true, data: body.data as T };
      }
      if (body && body.retry !== true && res.status !== 429) {
        return { ok: false, error: body.error || `The server answered ${res.status}.`, stop: null };
      }
      // No JSON at all is something in between: a proxy's error page, say.
      error = body?.error || `The server sent an unexpected answer (HTTP ${res.status}).`;
      byGoogle = body?.limited === true;
      limited = res.status === 429 || byGoogle;
    } catch (e) {
      if (opts.signal.aborted) throw e;
      error = "Could not reach the server.";
    }
    failedAt = Date.now();
    const took = Math.min(failedAt - sentAt, ONE_TRY_MS);
    spent += took;
    if (pausedFor !== null) pausedFor += took;
    else if (byGoogle) pausedFor = 0;
    const tooLong = tries > 0 && spent > GIVE_UP_AFTER_MS;
    // Told to wait just now: then it waits, while there is patience and time
    // for it. What the look before this try found was about the tries before.
    const toWait = limited && tries < patience.length && !tooLong;
    // The count is looked at again here: steps side by side have all had
    // their look by the time the first of them is given up on.
    if (alone && others && !toWait && others.givenUp < others.inARow) {
      others.givenUp++;
      return { ok: false, error, stop: null, givenUp: true };
    }
    // Out of time, with the look at the others left out before this try: it
    // had been asked to wait. Whether this is the one step or everybody is
    // not known, then, whatever this try was told. How long a try is going to
    // take is not known beforehand either, so it gets one more, with the look
    // before it, and that one decides between giving up the step and the job.
    if (tooLong && unlooked && tries < patience.length) closing = true;
    else if (tries >= patience.length || tooLong) {
      // A limit that was waited out: Google asks for a pause now, and first
      // asked half of all the patience ago, or longer. Not one that was only
      // the last word: after four minutes of a server that could not be
      // reached, a single "slow down" from Google has been waited for by
      // nobody. Taken for waited out, it had the export carry on at once and
      // leave out what Google refused for it. And only with the last word:
      // a stop whose last try was told something else, or nothing, is a stop
      // for that, however long Google had asked before it. The price is one
      // more wait for an export that has nothing in its file yet.
      const waitedOut = byGoogle && pausedFor !== null && pausedFor >= waitedOutAfter;
      return { ok: false, error, stop: "unreachable", ...(waitedOut ? { limited: true as const } : {}) };
    }
    const ms = patience[tries];
    opts.onWait?.(`${sentence(error)} Trying again in ${Math.round(ms / 1000)} s…`);
    const from = Date.now();
    await wait(ms, opts.signal);
    // As long as it really was: a wait ends early when the connection is back.
    if (pausedFor !== null) pausedFor += Math.max(0, Math.min(Date.now() - from, ms));
    opts.onWait?.(null);
  }
}
