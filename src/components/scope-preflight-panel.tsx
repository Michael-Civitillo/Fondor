"use client";

import {
  AlertTriangle,
  CheckCircle2,
  ExternalLink,
  Loader2,
  RefreshCw,
  XCircle,
} from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button, buttonVariants } from "@/components/ui/button";
import { CopyButton } from "@/components/copy-button";
import { MoreInfo } from "@/components/more-info";
import {
  connectionIsHealthy,
  describeDiagnosis,
  diagnoseCheckError,
} from "@/lib/connection-diagnosis";
import { apiLibraryLink, delegationLink } from "@/lib/google-links";
import type { PreflightResult } from "@/lib/preflight";
import {
  PERMISSION_SETS,
  REQUIRED_APIS,
  scopesForSet,
  type PermissionSet,
} from "@/lib/required-scopes";
import { cn } from "@/lib/utils";

export type PreflightState =
  | { kind: "loading" }
  | { kind: "ok"; data: PreflightResult }
  | { kind: "error"; message: string };

function setName(set: PermissionSet): string {
  return PERMISSION_SETS.find((s) => s.id === set)?.name ?? set;
}

function plural(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

/** How many missing permissions are named before "and N more". */
const MISSING_SHOWN = 6;

/**
 * The result of a connection check, as something to act on: what is wrong in
 * one sentence, the link that fixes it with the details filled in, and
 * Google's answer for each permission underneath for whoever wants it.
 */
export function ScopePreflightPanel({
  state,
  onRetry,
  onSwitchSet,
}: {
  state: PreflightState;
  onRetry: () => void;
  /**
   * Offered when Google turns out to have authorised the other permission
   * list: switch the tenant to it and check again.
   */
  onSwitchSet?: (set: PermissionSet) => void;
}) {
  if (state.kind === "loading") {
    return (
      <div
        data-testid="connection-check"
        data-state="loading"
        className="mt-2 flex items-center gap-2 rounded-lg border bg-muted/30 px-3.5 py-3 text-sm text-muted-foreground"
      >
        <Loader2 className="size-4 animate-spin" />
        Checking the connection with Google…
      </div>
    );
  }

  if (state.kind === "error") {
    const text = describeDiagnosis(diagnoseCheckError(state.message), {
      total: 0,
      missing: 0,
      adminEmail: "",
    });
    return (
      <Alert
        variant="destructive"
        className="mt-2"
        data-testid="connection-check"
        data-state="error"
      >
        <XCircle />
        <AlertTitle>{text.title}</AlertTitle>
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
  // Refused by Google, and not answered: only the first says anything about
  // what is authorised.
  const refused = data.results.filter((r) => r.answer === "refused");
  const failing = data.results.filter((r) => !r.authorized);
  const unclear = failing.length - refused.length;
  const passing = data.results.filter((r) => r.authorized);
  const scopes = scopesForSet(data.permissionSet).map((s) => s.scope);
  const text = describeDiagnosis(data.diagnosis, {
    total: data.results.length,
    missing: refused.length,
    unclear,
    adminEmail: data.adminEmail,
  });
  const disabledApis = data.apis.filter((a) => a.state === "disabled");
  const works = connectionIsHealthy(data);
  // Authorising in Google is the fix for these two and only these two.
  const needsDelegation = data.diagnosis === "missing" || data.diagnosis === "not-delegated";
  const tokensOk = data.diagnosis === "ok";
  // Works, as far as anyone could tell: not a failure to shout about.
  const mild = tokensOk || data.diagnosis === "incomplete";

  return (
    <Alert
      variant={works ? "success" : mild ? "warning" : "destructive"}
      className="mt-2"
      data-testid="connection-check"
      data-state={works ? "ok" : "problem"}
      data-diagnosis={data.diagnosis}
    >
      {works ? <CheckCircle2 /> : mild ? <AlertTriangle /> : <XCircle />}
      <AlertTitle>
        {works
          ? `Connected. ${text.title}`
          : tokensOk
            ? "The permissions are authorised, and one thing still needs fixing"
            : text.title}
      </AlertTitle>
      <AlertDescription className="space-y-3">
        <div className="text-xs text-muted-foreground">
          Acting as <code className="font-mono break-all">{data.adminEmail}</code>
          {data.serviceAccountEmail && (
            <>
              {" "}
              through{" "}
              <code className="font-mono break-all">{data.serviceAccountEmail}</code>
            </>
          )}
          , with{" "}
          {data.permissionSet === "audit"
            ? "the audits-only permissions"
            : "the full set of permissions"}
          .
        </div>

        {/* Which ones, and what stops working without them: the question
            "2 of 15 are missing" raises, answered without a click. */}
        {data.diagnosis === "missing" && (
          <ul className="space-y-1 text-sm" data-testid="missing-permissions">
            {refused.slice(0, MISSING_SHOWN).map((r) => (
              <li key={r.scope}>
                <span className="font-medium text-foreground">{r.label}</span>
                <span className="text-muted-foreground">: {r.feature}</span>
              </li>
            ))}
            {refused.length > MISSING_SHOWN && (
              <li className="text-muted-foreground">
                and {refused.length - MISSING_SHOWN} more, listed below
              </li>
            )}
          </ul>
        )}

        {!tokensOk && text.advice && <div>{text.advice}</div>}
        {data.diagnosis === "missing" && unclear > 0 && (
          <div>
            For {unclear} more there was no clear answer: check again once the
            others are authorised.
          </div>
        )}

        {data.suggestedSet && (
          <div className="rounded-md border border-warning/30 bg-card px-3 py-2.5 text-sm">
            <p>
              Google has authorised the{" "}
              <strong>{setName(data.suggestedSet)}</strong> list for this
              service account, and this tenant is set to{" "}
              <strong>{setName(data.permissionSet)}</strong>. The two have to
              match.
            </p>
            {onSwitchSet && (
              <Button
                variant="outline"
                size="xs"
                className="mt-2"
                onClick={() => onSwitchSet(data.suggestedSet!)}
                data-testid="switch-permission-set"
              >
                Switch this tenant to {setName(data.suggestedSet)}
              </Button>
            )}
          </div>
        )}

        {needsDelegation && (
          <div className="space-y-2">
            <a
              href={delegationLink(data.serviceAccountClientId, scopes)}
              target="_blank"
              rel="noopener noreferrer"
              data-testid="delegation-link"
              className={cn(buttonVariants({ variant: "outline", size: "sm" }))}
            >
              Open the Admin console, filled in
              <ExternalLink />
            </a>
            <p className="text-xs text-muted-foreground">
              It opens the &quot;add a client&quot; form with this client ID and{" "}
              {scopes.length === 1 ? "the scope" : `all ${scopes.length} scopes`}{" "}
              entered and &quot;overwrite&quot; ticked. Press Authorise there,
              then check again here. If the form opens empty, paste these in:
            </p>
            <div className="flex flex-wrap items-center gap-2 text-xs">
              {data.serviceAccountClientId && (
                <span className="inline-flex items-center gap-1.5 rounded-md border bg-card py-1 pr-1 pl-2">
                  Client ID{" "}
                  <code className="font-mono">{data.serviceAccountClientId}</code>
                  <CopyButton value={data.serviceAccountClientId} label="Copy client ID" />
                </span>
              )}
              <span className="inline-flex items-center gap-1.5 rounded-md border bg-card py-1 pr-1 pl-2">
                {scopes.length} scopes
                <CopyButton value={scopes.join(",")} label="Copy scopes" />
              </span>
            </div>
          </div>
        )}

        {data.adminRole === "none" && (
          <div className="rounded-md border border-danger/25 bg-card px-3 py-2.5">
            <strong>
              Google does not accept {data.adminEmail} as an administrator.
            </strong>{" "}
            It issued the permissions, then refused an admin request made as
            this address: it is an ordinary user, or its admin role can&apos;t
            read users. Use the address of a super admin.
          </div>
        )}
        {mild && data.adminRole === "delegated" && (
          <div className="text-xs text-muted-foreground">
            {data.adminEmail} is a delegated admin, not a super admin. Pages
            that need rights its admin role lacks will be refused by Google.
          </div>
        )}

        {disabledApis.length > 0 && (
          <div className="space-y-1.5 rounded-md border border-danger/25 bg-card px-3 py-2.5">
            <p>
              <strong>
                {disabledApis.length === 1 ? "An API is" : "Some APIs are"}{" "}
                switched off in the key&apos;s Google Cloud project.
              </strong>{" "}
              Enable {disabledApis.length === 1 ? "it" : "each"}, wait a
              minute, then check again:
            </p>
            <ul className="flex flex-wrap gap-2">
              {disabledApis.map((a) => (
                <li key={a.id}>
                  <a
                    href={apiLibraryLink(a.id, data.projectId)}
                    target="_blank"
                    rel="noopener noreferrer"
                    className={cn(buttonVariants({ variant: "outline", size: "xs" }))}
                  >
                    {REQUIRED_APIS.find((r) => r.id === a.id)?.name ?? a.id}
                    <ExternalLink />
                  </a>
                </li>
              ))}
            </ul>
          </div>
        )}

        {failing.length > 0 && (
          <MoreInfo
            // Not "refused" when some, or all, only got no answer.
            label={
              unclear === 0
                ? `Google's answer for the ${plural(refused.length, "refused permission")}`
                : `What happened, permission by permission (${failing.length})`
            }
          >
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
                      <span className="font-medium">
                        {r.answer === "refused" || r.answer === "rejected"
                          ? "Google said:"
                          : r.answer === "unsigned"
                            ? "The key could not be used:"
                            : "No answer from Google:"}
                      </span>{" "}
                      {r.error}
                    </div>
                  )}
                </li>
              ))}
            </ul>
          </MoreInfo>
        )}

        {passing.length > 0 && (
          <MoreInfo
            label={`${passing.length} authorised ${
              passing.length === 1 ? "permission" : "permissions"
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

        <Button variant="outline" size="xs" onClick={onRetry} data-testid="connection-recheck">
          <RefreshCw />
          Check again
        </Button>
      </AlertDescription>
    </Alert>
  );
}
