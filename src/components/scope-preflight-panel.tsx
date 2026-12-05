"use client";

import { CheckCircle2, XCircle, Loader2, RefreshCw } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { MoreInfo } from "@/components/more-info";
import type { PreflightResult } from "@/lib/preflight";

export type PreflightState =
  | { kind: "loading" }
  | { kind: "ok"; data: PreflightResult }
  | { kind: "error"; message: string };

export function ScopePreflightPanel({
  state,
  onRetry,
}: {
  state: PreflightState;
  onRetry: () => void;
}) {
  if (state.kind === "loading") {
    return (
      <div className="mt-2 flex items-center gap-2 rounded-lg border bg-muted/30 px-3.5 py-3 text-sm text-muted-foreground">
        <Loader2 className="size-4 animate-spin" />
        Checking each scope with Google…
      </div>
    );
  }

  if (state.kind === "error") {
    return (
      <Alert variant="destructive" className="mt-2">
        <XCircle />
        <AlertTitle>The scope check could not run</AlertTitle>
        <AlertDescription className="space-y-2">
          <div className="break-words">{state.message}</div>
          <Button variant="outline" size="xs" onClick={onRetry}>
            <RefreshCw />
            Try again
          </Button>
        </AlertDescription>
      </Alert>
    );
  }

  const { data } = state;
  const failing = data.results.filter((r) => !r.authorized);
  const passing = data.results.filter((r) => r.authorized);
  const allOk = failing.length === 0;

  return (
    <Alert variant={allOk ? "success" : "destructive"} className="mt-2">
      {allOk ? <CheckCircle2 /> : <XCircle />}
      <AlertTitle>
        {allOk
          ? `All ${passing.length} required scopes are authorised`
          : `${failing.length} of ${data.results.length} scopes are not authorised`}
      </AlertTitle>
      <AlertDescription className="space-y-3">
        <div className="text-xs text-muted-foreground">
          Impersonating{" "}
          <code className="font-mono break-all">{data.adminEmail}</code>
          {data.serviceAccountClientId && (
            <>
              {" "}
              with service account client ID{" "}
              <code className="font-mono break-all">
                {data.serviceAccountClientId}
              </code>
            </>
          )}
        </div>

        {!allOk && (
          <>
            <div>
              In the Admin console, go to Security, then Access and data
              control, then API controls, then Manage Domain Wide Delegation.
              Edit the entry with the client ID above and add{" "}
              {failing.length === 1 ? "this scope" : "these scopes"} to its
              list:
            </div>
            <ul className="space-y-1.5">
              {failing.map((r) => (
                <li
                  key={r.scope}
                  className="space-y-0.5 rounded-md border border-danger/25 bg-card px-2.5 py-2 text-xs"
                >
                  <div className="font-medium text-foreground">{r.label}</div>
                  <code className="block font-mono break-all text-foreground/80">
                    {r.scope}
                  </code>
                  <div className="text-muted-foreground">{r.feature}</div>
                  {r.error && (
                    <div className="break-words">
                      <span className="font-medium">Google said:</span>{" "}
                      {r.error}
                    </div>
                  )}
                </li>
              ))}
            </ul>
          </>
        )}

        {passing.length > 0 && (
          <MoreInfo
            label={`${passing.length} authorised ${
              passing.length === 1 ? "scope" : "scopes"
            }`}
          >
            <ul className="space-y-1">
              {passing.map((r) => (
                <li key={r.scope} className="font-mono break-all">
                  {r.scope}
                </li>
              ))}
            </ul>
          </MoreInfo>
        )}

        <Button variant="outline" size="xs" onClick={onRetry}>
          <RefreshCw />
          Check again
        </Button>
      </AlertDescription>
    </Alert>
  );
}
