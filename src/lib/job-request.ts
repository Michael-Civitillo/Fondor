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
 * comes back as a reason to stop, with the rest of the job still to do.
 *
 * For requests that are safe to repeat only.
 */

/** Waits before a step is asked for again: a little over four minutes in all. */
export const PATIENCE_MS: readonly number[] = [
  2_000, 5_000, 10_000, 20_000, 30_000, 60_000, 60_000, 60_000,
];

export type JobReply<T> =
  | { ok: true; data: T }
  | {
      ok: false;
      error: string;
      /**
       * null: this one step was refused, and the next may be fine.
       * "signed-out": nothing more until somebody signs in again.
       * "unreachable": the server, or Google behind it, has not been usable
       * for as long as it makes sense to wait.
       */
      stop: null | "signed-out" | "unreachable";
    };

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
      globalThis.removeEventListener?.("online", done);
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
  }
): Promise<JobReply<T>> {
  const patience = opts.patience ?? PATIENCE_MS;
  for (let tries = 0; ; tries++) {
    let error: string;
    try {
      const res = await send();
      // Only the gate in front of the server answers this: a refusal by
      // Google never comes through as one.
      if (res.status === 401) return { ok: false, error: SIGNED_OUT, stop: "signed-out" };
      const body = await res.json().catch(() => null);
      if (opts.signal.aborted && !opts.keepAnswer) {
        throw new DOMException("Aborted", "AbortError");
      }
      if (body?.success) return { ok: true, data: body.data as T };
      if (body && body.retry !== true && res.status !== 429) {
        return { ok: false, error: body.error || `The server answered ${res.status}.`, stop: null };
      }
      // No JSON at all is something in between: a proxy's error page, say.
      error = body?.error || `The server sent an unexpected answer (HTTP ${res.status}).`;
    } catch (e) {
      if (opts.signal.aborted) throw e;
      error = "Could not reach the server.";
    }
    if (tries >= patience.length) return { ok: false, error, stop: "unreachable" };
    const ms = patience[tries];
    opts.onWait?.(`${sentence(error)} Trying again in ${Math.round(ms / 1000)} s…`);
    await wait(ms, opts.signal);
    opts.onWait?.(null);
  }
}
