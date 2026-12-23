/**
 * Wait for `work`, but not for ever: rejects with `message` once `ms` have
 * passed. For calls into a library that has no time limit of its own on some
 * part of the job, where one stalled connection would otherwise leave a page
 * waiting for good.
 *
 * It stops the waiting, not the work: whatever is still running is left to
 * end by itself, and its result is dropped. The timer is cleared as soon as
 * the wait is over, so it never keeps anything alive.
 */
export async function withDeadline<T>(
  work: Promise<T>,
  ms: number,
  message: string
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
