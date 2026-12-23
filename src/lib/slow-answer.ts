/**
 * Getting an answer that takes its time through whatever stands between the
 * server and the browser.
 *
 * A reverse proxy gives up on an answer that has not begun: nginx after 60
 * seconds, Cloudflare after 100. One step of a long job can take longer than
 * that, a 50 MB message on a slow line for one. The page was then given the
 * proxy's error in place of an answer that was on its way, asked again, and
 * got no further.
 *
 * So the beginning of a late answer is sent ahead: a space every few seconds,
 * which means nothing in front of a JSON document. The status is out with the
 * first of them and is always 200. Only for routes whose callers go by
 * `success` in the body.
 */
const LATE_AFTER_MS = 20_000;
const SPACE_EVERY_MS = 15_000;
const SPACE = new TextEncoder().encode(" ");

export interface SlowAnswerTiming {
  lateAfterMs?: number;
  spaceEveryMs?: number;
}

/** What `work` resolves to, or null when it has not after `ms`. */
async function within<T>(work: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), ms)));
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

async function* spacesThen(
  work: Promise<Response>,
  everyMs: number
): AsyncGenerator<Uint8Array, void, void> {
  let answer: Response | null = null;
  while (!answer) {
    yield SPACE;
    answer = await within(work, everyMs);
  }
  if (!answer.body) return;
  const reader = answer.body.getReader();
  let finished = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      yield value;
    }
    finished = true;
  } finally {
    // The reader went away: let the answer go of what it holds.
    if (!finished) await reader.cancel().catch(() => {});
  }
}

/** A route handler whose answer begins in time, however long the work takes. */
export function answersInTime<A extends unknown[]>(
  handler: (...args: A) => Promise<Response>,
  { lateAfterMs = LATE_AFTER_MS, spaceEveryMs = SPACE_EVERY_MS }: SlowAnswerTiming = {}
): (...args: A) => Promise<Response> {
  return async (...args) => {
    const work = handler(...args);
    const inTime = await within(work, lateAfterMs);
    if (inTime) return inTime;
    const pieces = spacesThen(work, spaceEveryMs);
    const body = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          const { done, value } = await pieces.next();
          if (done) controller.close();
          else controller.enqueue(value);
        },
        cancel: () => void pieces.return(),
      },
      // Nothing ahead of the reader: a mailbox page is let go of as it is sent.
      { highWaterMark: 0 }
    );
    return new Response(body, {
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
        // For nginx: pass each piece on as it comes.
        "X-Accel-Buffering": "no",
      },
    });
  };
}
