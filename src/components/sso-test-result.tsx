"use client";

import { CheckCircle2, XCircle } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import type { SsoTestResult } from "@/lib/sso-types";

/** Next-step advice keyed by the failure codes the callback and popup emit. */
const HINTS: Record<string, string> = {
  not_allowed:
    "Add this address or its domain under \"Who can sign in\", save, and test again.",
  no_email:
    "Configure the provider to include an email claim in ID tokens (Microsoft Entra ID: Token configuration → add optional claim \"email\").",
  email_unverified:
    "Either the provider marks this address unverified, or it never sent an email_verified claim. Verify the address at the provider, configure the claim or, if the provider's directory is the source of truth, set APP_SSO_TRUST_UNVERIFIED_EMAIL=true on the server.",
  exchange_failed:
    "Check the client ID and secret, and that the redirect URI is registered exactly as shown in the wizard.",
  discovery_failed:
    "The server couldn't reach the issuer. Check the issuer URL and the server's outbound network access.",
  idp_denied:
    "The provider refused or the sign-in was cancelled. Make sure this account is assigned to the application.",
  idp_error:
    "The provider reported an error. The details above usually name the setting that is wrong.",
  popup_blocked: "Allow pop-ups for this site, then run the test again.",
  unauthorized:
    "Your session expired while the wizard was open. Reload the page, sign in, and run the test again.",
  start_failed:
    "The server couldn't begin the sign-in. Check the server log for the full error.",
};

/**
 * While a test runs whose window can no longer be seen from this page: it was
 * closed, or the provider keeps its sign-in page apart from ours.
 */
export function SsoTestWindowGone({ onStop }: { onStop: () => void }) {
  return (
    <div
      className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground"
      data-testid="sso-test-window-gone"
    >
      <span className="min-w-0 flex-1">
        Finish signing in in the test window: the result comes here by itself. If
        you closed that window, stop and run the test again.
      </span>
      <Button size="xs" variant="outline" onClick={onStop}>
        Stop waiting
      </Button>
    </div>
  );
}

export function SsoTestResultPanel({ result }: { result: SsoTestResult }) {
  if (result.ok) {
    return (
      <Alert variant="success">
        <CheckCircle2 />
        <AlertTitle>Sign-in test passed</AlertTitle>
        <AlertDescription className="space-y-1">
          <div>
            Signed in as{" "}
            <code className="font-mono break-all">{result.email}</code>
            {result.name ? ` (${result.name})` : ""}.
          </div>
          {result.accessReason && (
            <div>Access granted because {result.accessReason}.</div>
          )}
          <div>No session was created by the test.</div>
        </AlertDescription>
      </Alert>
    );
  }

  const hint = result.code ? HINTS[result.code] : undefined;
  return (
    <Alert variant="destructive">
      <XCircle />
      <AlertTitle>Sign-in test failed</AlertTitle>
      <AlertDescription className="space-y-1">
        <div>{result.message ?? "The test did not complete."}</div>
        {result.email && (
          <div>
            Account: <code className="font-mono break-all">{result.email}</code>
          </div>
        )}
        {result.detail && (
          <div className="break-all">
            <code className="font-mono text-xs">{result.detail}</code>
          </div>
        )}
        {hint && <div className="pt-1">{hint}</div>}
      </AlertDescription>
    </Alert>
  );
}
