import { useEffect, useRef } from "react";

/** Whether this click would take the browser to another page of the app in this tab. */
function leavesPage(e: MouseEvent): boolean {
  if (e.defaultPrevented || e.button !== 0) return false;
  if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return false;
  const link = (e.target as Element | null)?.closest?.("a[href]") as HTMLAnchorElement | null;
  if (!link || (link.target && link.target !== "_self") || link.hasAttribute("download")) return false;
  const to = new URL(link.href, window.location.href);
  return to.origin === window.location.origin && to.pathname !== window.location.pathname;
}

/**
 * Ask before somebody leaves a page whose job would stop, or whose results
 * would be lost. `message` says which, and null asks nothing.
 *
 * Covers links inside the app, which never reload the page, and reloading,
 * closing the tab or typing another address, for which the browser shows a
 * question of its own.
 *
 * `onLeave` runs when the page is really going, before the browser cancels
 * the requests in flight. React's own clean-up does not run then, and a job
 * that sees its request fail takes it for a lost connection.
 */
export function useLeaveGuard(message: string | null, onLeave?: () => void): void {
  const leave = useRef(onLeave);
  useEffect(() => {
    leave.current = onLeave;
  });

  useEffect(() => {
    if (message === null) return;
    const onClick = (e: MouseEvent) => {
      if (!leavesPage(e) || window.confirm(message)) return;
      e.preventDefault();
      e.stopPropagation();
    };
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      // What browsers looked at before preventDefault().
      e.returnValue = true;
    };
    const onPageHide = () => leave.current?.();
    document.addEventListener("click", onClick, true);
    window.addEventListener("beforeunload", onBeforeUnload);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      document.removeEventListener("click", onClick, true);
      window.removeEventListener("beforeunload", onBeforeUnload);
      window.removeEventListener("pagehide", onPageHide);
    };
  }, [message]);
}
