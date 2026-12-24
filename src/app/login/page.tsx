"use client";

import { useEffect, useState, Suspense, type CSSProperties } from "react";
import { useSearchParams } from "next/navigation";
import Image from "next/image";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Button, buttonVariants } from "@/components/ui/button";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Loader2, KeyRound, XCircle } from "lucide-react";
import { cn } from "@/lib/utils";
import { SSO_ERROR_MESSAGES, type SsoLoginStatus } from "@/lib/sso-types";
import { safeNextPath } from "@/lib/safe-next";
import { pathKeepingTenant } from "@/lib/tenant-client";

const logoGlow = {
  "--rgb-glow-spread": "4px",
  "--rgb-glow-blur": "14px",
  "--rgb-speed": "10s",
} as CSSProperties;

const PASSWORD_ONLY: SsoLoginStatus = {
  ssoEnabled: false,
  ssoDisplayName: null,
  passwordLoginEnabled: true,
};

/**
 * Go on to the page that was asked for, once signed in: as a page that is
 * loaded, not one the router moves to.
 *
 * The router keeps what it has learnt of the links on a page, for minutes.
 * Of a link it looked at after the session had ended, that is "this goes to
 * the sign-in page". Asked to move there after signing in, it answered from
 * that: no request was made and the sign-in page stayed, however often the
 * password was given. That is the usual way back in: a tab left open over
 * lunch, a click, the password. Loading the page forgets all of it. It would
 * forget the tenant the tab was on as well, and take the server's: the caller
 * asks for the path that keeps it (pathKeepingTenant).
 *
 * In the place of this page, as the router's move was: Back from there leads
 * to where the link was followed, and not to a sign-in form for somebody who
 * is signed in.
 */
function leaveFor(next: string) {
  window.location.replace(next);
}

/** For how long the button stays off once the tab is on its way to the next page. */
const STOPPED_LOAD_MS = 10_000;

function LoginInner() {
  const params = useSearchParams();
  // Same rules as the single sign-on routes: a `next` that would bounce into
  // an API route or back to this page is dropped to "/".
  const next = safeNextPath(params.get("next"));
  const ssoErrorCode = params.get("sso_error");
  const [password, setPassword] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // null while the sign-in options are still loading.
  const [sso, setSso] = useState<SsoLoginStatus | null>(null);
  // False only when the server said APP_PASSWORD is not set: the one case in
  // which the form below cannot work and the operator has something to do.
  const [passwordConfigured, setPasswordConfigured] = useState(true);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/auth/sso/status")
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((d) => {
        if (cancelled) return;
        setPasswordConfigured(d?.passwordConfigured !== false);
        setSso({
          ssoEnabled: d?.ssoEnabled === true,
          ssoDisplayName:
            typeof d?.ssoDisplayName === "string" ? d.ssoDisplayName : null,
          passwordLoginEnabled: d?.passwordLoginEnabled !== false,
        });
      })
      .catch(() => {
        // The status endpoint failing must not hide the password form: it is
        // still gated by APP_PASSWORD on the server.
        if (!cancelled) setSso(PASSWORD_ONLY);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setSubmitting(true);
    setError(null);
    // Signed in and on the way: the button stays off until the page is there.
    let leaving = false;
    try {
      const res = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || "Login failed");
        return;
      }
      leaving = true;
      // Should the load be stopped by hand, the form is still here, and its
      // button comes back.
      window.setTimeout(() => setSubmitting(false), STOPPED_LOAD_MS);
      // Checked again: the tenant is added to a path that was checked before.
      // Signed in, the tab goes on, whatever becomes of that.
      leaveFor(safeNextPath(await pathKeepingTenant(next).catch(() => next)));
    } catch {
      setError("Could not reach the server.");
    } finally {
      if (!leaving) setSubmitting(false);
    }
  }

  const ssoMessage = ssoErrorCode
    ? SSO_ERROR_MESSAGES[ssoErrorCode] ?? SSO_ERROR_MESSAGES.server_error
    : null;
  const ssoHref = `/api/auth/oidc/start?next=${encodeURIComponent(next)}`;
  const showSso = sso?.ssoEnabled === true;
  const showPassword = sso?.passwordLoginEnabled !== false;
  const bannerText = error ?? (password || submitting ? null : ssoMessage);

  const subtitle =
    showSso && showPassword
      ? "Use your organisation account, or the Open Admin password."
      : showSso
        ? "Use your organisation account to continue."
        : "Enter the Open Admin password to continue.";

  return (
    <div className="relative flex min-h-screen items-center justify-center overflow-hidden p-6">
      <div
        aria-hidden
        className="pointer-events-none absolute inset-0 -z-10"
        style={{
          background:
            "radial-gradient(60% 45% at 50% 0%, color-mix(in oklab, var(--primary) 12%, transparent), transparent 70%)",
        }}
      />
      <div className="w-full max-w-sm">
        <div className="mb-6 flex flex-col items-center text-center">
          <span className="rgb-glow rounded-xl" style={logoGlow}>
            <span className="rgb-glow-aura" aria-hidden="true" />
            <Image
              src="/logo.svg"
              alt="Fondor Open Admin"
              width={48}
              height={48}
              className="relative block rounded-xl"
              priority
            />
          </span>
          <h1 className="mt-4 text-xl font-semibold tracking-tight">
            Sign in to Fondor Open Admin
          </h1>
          <p className="mt-1 max-w-xs text-sm text-pretty text-muted-foreground">
            {subtitle}
          </p>
        </div>

        <Card>
          <CardContent>
            <div className="space-y-4">
              {bannerText && (
                <Alert variant="destructive">
                  <XCircle />
                  <AlertDescription>{bannerText}</AlertDescription>
                </Alert>
              )}

              {sso === null ? (
                <div className="flex items-center justify-center gap-2 py-6 text-sm text-muted-foreground">
                  <Loader2 className="h-4 w-4 animate-spin" />
                  Loading sign-in options…
                </div>
              ) : (
                <>
                  {showSso && (
                    <a
                      href={ssoHref}
                      className={cn(buttonVariants({ size: "lg" }), "w-full")}
                      data-testid="sso-login"
                    >
                      <KeyRound />
                      Continue with {sso.ssoDisplayName ?? "single sign-on"}
                    </a>
                  )}

                  {showSso && showPassword && (
                    <div className="flex items-center gap-3 text-[11px] uppercase tracking-wider text-muted-foreground">
                      <span className="h-px flex-1 bg-border" />
                      or
                      <span className="h-px flex-1 bg-border" />
                    </div>
                  )}

                  {showPassword && (
                    <form onSubmit={submit} className="space-y-4">
                      <div className="space-y-2">
                        <Label htmlFor="password">Password</Label>
                        <Input
                          id="password"
                          type="password"
                          value={password}
                          onChange={(e) => setPassword(e.target.value)}
                          autoFocus={!showSso}
                          required
                        />
                      </div>
                      <Button
                        type="submit"
                        size="lg"
                        className="w-full"
                        disabled={!password || submitting}
                      >
                        {submitting ? <Loader2 className="animate-spin" /> : "Sign in"}
                      </Button>
                      {!passwordConfigured && (
                        <p
                          className="text-xs text-muted-foreground text-center"
                          data-testid="password-not-set"
                        >
                          No password is set yet. Set{" "}
                          <code className="rounded bg-muted px-1 font-mono">APP_PASSWORD</code>{" "}
                          on the server and restart it to sign in.
                        </p>
                      )}
                    </form>
                  )}

                  {showSso && !showPassword && (
                    <p className="text-xs text-muted-foreground text-center">
                      Password sign-in is turned off. Set{" "}
                      <code className="rounded bg-muted px-1 font-mono">APP_SSO_DISABLED=true</code>{" "}
                      on the server to restore it.
                    </p>
                  )}
                </>
              )}
            </div>
          </CardContent>
        </Card>

        <p className="mt-6 text-center text-xs text-muted-foreground">
          Fondor Open Admin for Google Workspace
        </p>
      </div>
    </div>
  );
}

export default function LoginPage() {
  return (
    <Suspense fallback={null}>
      <LoginInner />
    </Suspense>
  );
}
