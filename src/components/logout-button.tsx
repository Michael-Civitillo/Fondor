"use client";

import { useState } from "react";
import { LogOut, Loader2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { mayLeave } from "@/lib/use-leave-guard";
import { cn } from "@/lib/utils";

export function LogoutButton({ className }: { className?: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  // The session is only gone once the server has answered. Going to the login
  // page regardless looked like being signed out, on a computer that wasn't.
  const [failed, setFailed] = useState(false);

  async function logout() {
    if (busy || !mayLeave()) return;
    setBusy(true);
    setFailed(false);
    const done = await fetch("/api/auth/logout", { method: "POST" }).then(
      // 401: the session had ended already.
      (res) => res.ok || res.status === 401,
      () => false
    );
    if (done) {
      // To the sign-in page first, and only then anew: a refresh of the page
      // that is being left would write its address back as the router knows
      // it, with a tenant that the tab has moved on from (clearAddressTenant).
      router.replace("/login");
      router.refresh();
    } else {
      setFailed(true);
      setBusy(false);
    }
  }

  return (
    <>
      <button
        type="button"
        onClick={logout}
        disabled={busy}
        title="Sign out"
        aria-label="Sign out"
        className={cn(
          "inline-flex size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground outline-none transition-colors",
          "hover:bg-sidebar-accent hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/40 disabled:opacity-50",
          className
        )}
      >
        {busy ? (
          <Loader2 className="size-4 animate-spin" />
        ) : (
          <LogOut className="size-4" />
        )}
      </button>
      {failed && (
        <p
          role="alert"
          className="absolute inset-x-3 bottom-full mb-2 rounded-lg border border-danger/40 bg-card p-2 text-xs text-danger-fg shadow-xs"
        >
          You may still be signed in: the server did not answer. Try again.
        </p>
      )}
    </>
  );
}
