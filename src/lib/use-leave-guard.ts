import { useEffect, useRef } from "react";

/** What would be lost by leaving the page, while something would. */
const reasons = new Set<{ readonly message: string }>();

/**
 * Whether the page may be left. Asks when something would be lost. Links and
 * the Back button are looked after here; for anything else that leaves the
 * page, such as signing out.
 */
export function mayLeave(): boolean {
  const [first] = reasons;
  return !first || window.confirm(first.message);
}

/** Whether this click would take the browser to another page of the app in this tab. */
function leavesPage(e: MouseEvent): boolean {
  if (e.defaultPrevented || e.button !== 0) return false;
  if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return false;
  const link = (e.target as Element | null)?.closest?.("a[href]") as HTMLAnchorElement | null;
  if (!link || (link.target && link.target !== "_self") || link.hasAttribute("download")) return false;
  const to = new URL(link.href, window.location.href);
  return to.origin === window.location.origin && to.pathname !== window.location.pathname;
}

function onClick(e: MouseEvent) {
  if (!leavesPage(e) || mayLeave()) return;
  e.preventDefault();
  e.stopPropagation();
}

function onBeforeUnload(e: BeforeUnloadEvent) {
  e.preventDefault();
  // What browsers looked at before preventDefault().
  e.returnValue = true;
}

/** The part of the browser's Navigation API that is used here. */
type NavigateEvent = Event & {
  navigationType: "push" | "replace" | "reload" | "traverse";
  destination: { url: string; sameDocument: boolean };
};
const navigation = () => (window as { navigation?: EventTarget }).navigation;

/**
 * Back and Forward between pages of the app. The browser takes "no" for an
 * answer only once between two clicks or key presses, so that a page can't
 * keep anybody.
 */
function onNavigate(e: Event) {
  const { navigationType, destination, cancelable } = e as NavigateEvent;
  if (navigationType !== "traverse" || !destination.sameDocument || !cancelable) return;
  if (new URL(destination.url).pathname === window.location.pathname || mayLeave()) return;
  e.preventDefault();
}

function watch() {
  document.addEventListener("click", onClick, true);
  window.addEventListener("beforeunload", onBeforeUnload);
  navigation()?.addEventListener("navigate", onNavigate);
}

function unwatch() {
  document.removeEventListener("click", onClick, true);
  window.removeEventListener("beforeunload", onBeforeUnload);
  navigation()?.removeEventListener("navigate", onNavigate);
}

/**
 * Ask before somebody leaves a page whose job would stop, or whose results
 * would be lost. `message` says which, and null asks nothing.
 *
 * Covers links inside the app and the Back button, which never reload the
 * page, and reloading, closing the tab or typing another address, for which
 * the browser shows a question of its own.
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
    const reason = { message };
    if (reasons.size === 0) watch();
    reasons.add(reason);
    const onPageHide = () => leave.current?.();
    window.addEventListener("pagehide", onPageHide);
    return () => {
      reasons.delete(reason);
      if (reasons.size === 0) unwatch();
      window.removeEventListener("pagehide", onPageHide);
    };
  }, [message]);
}
