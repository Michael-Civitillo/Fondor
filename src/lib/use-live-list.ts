import { useCallback, useEffect, useRef, useState } from "react";

/**
 * A list that a long-running job updates one item at a time, shown on screen
 * a few times a second instead of on every update.
 *
 * A tenant-wide scan settles thousands of items, each from its own request.
 * Putting each one into React state as it lands (`setRows(prev =>
 * prev.map(...))`) copies the whole list and re-renders it per item, which is
 * quadratic in the size of the tenant: at a few thousand users the page spent
 * more time redrawing than the scan spent scanning. Here the job writes into
 * a plain array by index and the array is copied into state on a timer.
 *
 * The array handed to `reset` is the job's handle on the list. `patch` only
 * applies to the array that is current, so a job that is still winding down
 * after a newer one started (or after the page cleared its results) cannot
 * write into results that are not its own.
 */
export function useLiveList<T>(flushMs = 200) {
  const [items, setItems] = useState<T[]>([]);
  const live = useRef<T[]>([]);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  /** Show the list as it stands now, dropping any flush still waiting. */
  const flush = useCallback(() => {
    if (timer.current !== null) {
      clearTimeout(timer.current);
      timer.current = null;
    }
    setItems(live.current.slice());
  }, []);

  /** Replace the list outright and show it. Returns the array to patch. */
  const reset = useCallback(
    (list: T[]): T[] => {
      live.current = list;
      flush();
      return list;
    },
    [flush]
  );

  /**
   * Change one item of `list`, if `list` is still the current one. Shown on
   * the next flush, or at once with `now`.
   */
  const patch = useCallback(
    (list: T[], index: number, change: (item: T) => T, now = false) => {
      if (live.current !== list || index < 0 || index >= list.length) return;
      list[index] = change(list[index]);
      if (now) flush();
      else if (timer.current === null) timer.current = setTimeout(flush, flushMs);
    },
    [flush, flushMs]
  );

  /** The array being written to right now (not the copy in state). */
  const current = useCallback(() => live.current, []);

  useEffect(
    () => () => {
      if (timer.current !== null) clearTimeout(timer.current);
    },
    []
  );

  return { items, reset, patch, flush, current };
}
