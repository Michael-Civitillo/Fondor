"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  Card,
  CardAction,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { PageBody, PageHeader } from "@/components/page-header";
import { EmptyState } from "@/components/empty-state";
import { FeedbackAlert } from "@/components/feedback-alert";
import { MoreInfo } from "@/components/more-info";
import { CopyButton } from "@/components/copy-button";
import { ConfirmActionDialog } from "@/components/confirm-action-dialog";
import { SsoSetupWizard } from "@/components/sso-setup-wizard";
import { SsoTestResultPanel, SsoTestWindowGone } from "@/components/sso-test-result";
import {
  loadSsoConfig,
  removeSsoConfig,
  runSsoTest,
  saveSsoConfig,
  formatTimestamp,
  type SsoConfigResponse,
} from "@/lib/sso-client";
import {
  SSO_ONLY_CONFIRM_PHRASE,
  SSO_PROVIDER_PRESETS,
  type PublicSsoConfig,
  type SsoTestResult,
} from "@/lib/sso-types";
import {
  AlertTriangle,
  KeyRound,
  Loader2,
  Pencil,
  Power,
  PowerOff,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import { cn } from "@/lib/utils";

type TestState =
  | { kind: "idle" }
  | { kind: "running"; windowGone?: true }
  | { kind: "done"; result: SsoTestResult };

/** What to say about a request that failed. */
function problem(e: unknown, fallback: string): string {
  // fetch rejects with a TypeError when the server can't be reached at all.
  if (e instanceof TypeError) return "Could not reach the server.";
  return e instanceof Error ? e.message : fallback;
}

export default function SsoPage() {
  const [data, setData] = useState<SsoConfigResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [wizardOpen, setWizardOpen] = useState(false);
  const [busy, setBusy] = useState<"enable" | "disable" | "remove" | null>(null);
  const [confirm, setConfirm] = useState<"enable" | "disable" | "remove" | null>(null);
  // A failed change is shown in the dialog that started it.
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [test, setTest] = useState<TestState>({ kind: "idle" });
  const cancelTestRef = useRef<() => void>(() => {});

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setData(await loadSsoConfig());
      setError(null);
    } catch (e) {
      setError(problem(e, "The configuration could not be loaded."));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
    return () => cancelTestRef.current();
  }, [load]);

  const config = data?.config ?? null;
  const envDisabled = data?.envDisabled ?? false;

  function applySaved(cfg: PublicSsoConfig) {
    setData((d) => (d ? { ...d, config: cfg } : { config: cfg, envDisabled: false, configPath: "" }));
  }

  async function setEnabled(enabled: boolean, confirmPhrase?: string) {
    // Its failure belongs where it was asked for.
    const fromDialog = confirm !== null;
    setBusy(enabled ? "enable" : "disable");
    setError(null);
    setDialogError(null);
    try {
      applySaved(
        await saveSsoConfig(confirmPhrase ? { enabled, confirm: confirmPhrase } : { enabled })
      );
      setConfirm(null);
    } catch (e) {
      const text = problem(e, "Failed to update");
      if (fromDialog) setDialogError(text);
      else setError(text);
    } finally {
      setBusy(null);
    }
  }

  async function remove() {
    setBusy("remove");
    setError(null);
    setDialogError(null);
    try {
      await removeSsoConfig();
      setConfirm(null);
      setTest({ kind: "idle" });
      await load();
    } catch (e) {
      setDialogError(problem(e, "Failed to remove"));
    } finally {
      setBusy(null);
    }
  }

  function openConfirm(which: "enable" | "disable" | "remove") {
    setError(null);
    setDialogError(null);
    setConfirm(which);
  }

  function closeConfirm(open: boolean) {
    if (busy !== null || open) return;
    setDialogError(null);
    setConfirm(null);
  }

  function startTest() {
    cancelTestRef.current();
    setTest({ kind: "running" });
    cancelTestRef.current = runSsoTest(
      (result) => {
        setTest({ kind: "done", result });
        // The callback records the outcome on the config — refresh "last test".
        void load();
      },
      () => setTest({ kind: "running", windowGone: true })
    );
  }

  function stopTest() {
    cancelTestRef.current();
    setTest({ kind: "idle" });
  }

  const preset = config ? SSO_PROVIDER_PRESETS[config.provider] : null;
  const live = !!config?.enabled && !envDisabled;
  // Turning the password form off is the one lockout-capable switch: demand a
  // passing test first, and a typed confirmation on top.
  const enableNeedsTest = !!config && !config.passwordLoginEnabled && !config.lastTest?.ok;
  const lastTest = config?.lastTest ?? null;

  return (
    <>
      <PageHeader
        title="Single Sign-On"
        description="Let admins sign in with your identity provider as well as, or instead of, the shared password."
      />

      <PageBody width="narrow">
        <FeedbackAlert message={error ? { type: "error", text: error } : null} />

        {envDisabled && (
          <Alert variant="warning">
            <AlertTriangle />
            <AlertDescription>
              <code className="font-mono">APP_SSO_DISABLED=true</code> is set on
              the server: single sign-on is off and password sign-in is on,
              whatever is configured below.
            </AlertDescription>
          </Alert>
        )}

        {/* After a failed load the banner above says so; there is no card. */}
        {(data || loading) && (
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <KeyRound />
                Identity provider
              </CardTitle>
              {config && (
                <CardAction>
                  <Badge
                    variant={live ? "success" : envDisabled ? "warning" : "secondary"}
                    data-testid="sso-status-badge"
                  >
                    {live ? "Enabled" : envDisabled ? "Disabled by server" : "Disabled"}
                  </Badge>
                </CardAction>
              )}
            </CardHeader>

            <CardContent className="space-y-4">
              {!data ? (
                <div className="flex items-center justify-center gap-2 py-8 text-sm text-muted-foreground">
                  <Loader2 className="size-4 animate-spin" />
                  Loading the configuration…
                </div>
              ) : !config ? (
                <div className="pb-4 text-center">
                  <EmptyState className="pb-4">
                    No identity provider is connected. Setup works with Google,
                    Microsoft Entra ID, Okta or any other OpenID Connect provider.
                  </EmptyState>
                  <Button onClick={() => setWizardOpen(true)} data-testid="sso-setup">
                    <KeyRound />
                    Set up single sign-on
                  </Button>
                </div>
              ) : (
                <>
                  <dl className="divide-y rounded-lg border text-sm">
                    <Row label="Provider" value={preset?.label ?? config.provider} />
                    <Row label="Login button" value={`Continue with ${config.displayName}`} />
                    <Row label="Issuer" value={config.issuer} mono />
                    <Row label="Client ID" value={config.clientId} mono />
                    <Row
                      label="Client secret"
                      value={config.hasClientSecret ? "Stored" : "Missing"}
                    />
                    <Row
                      label="Redirect URI"
                      value={config.redirectUri}
                      mono
                      action={<CopyButton value={config.redirectUri} />}
                    />
                    <Row
                      label="Allowed domains"
                      value={
                        config.allowedDomains.length
                          ? config.allowedDomains.join(", ")
                          : "None"
                      }
                      mono={config.allowedDomains.length > 0}
                    />
                    <Row
                      label="Allowed addresses"
                      value={
                        config.allowedEmails.length
                          ? config.allowedEmails.join(", ")
                          : "None"
                      }
                      mono={config.allowedEmails.length > 0}
                    />
                    {config.allowAnyIdpUser && (
                      <Row label="Any provider account" value="Allowed" />
                    )}
                    <Row
                      label="Password sign-in"
                      value={config.passwordLoginEnabled ? "On" : "Off (single sign-on only)"}
                    />
                    <Row
                      label="Last test"
                      badge={
                        lastTest ? (
                          <Badge
                            variant={lastTest.ok ? "success" : "destructive"}
                            className="mr-2 align-middle"
                          >
                            {lastTest.ok ? "Passed" : "Failed"}
                          </Badge>
                        ) : undefined
                      }
                      value={
                        lastTest
                          ? `${formatTimestamp(lastTest.at)}${
                              lastTest.email ? ` · ${lastTest.email}` : ""
                            }${!lastTest.ok && lastTest.error ? ` · ${lastTest.error}` : ""}`
                          : "Never"
                      }
                    />
                  </dl>

                  <div className="flex flex-wrap items-center gap-2">
                    {config.enabled ? (
                      <Button
                        variant="outline"
                        onClick={() => openConfirm("disable")}
                        disabled={busy !== null}
                        data-testid="sso-disable"
                      >
                        {busy === "disable" ? (
                          <Loader2 className="animate-spin" />
                        ) : (
                          <PowerOff />
                        )}
                        Review &amp; disable
                      </Button>
                    ) : (
                      <Button
                        onClick={() =>
                          config.passwordLoginEnabled
                            ? void setEnabled(true)
                            : openConfirm("enable")
                        }
                        disabled={busy !== null || enableNeedsTest}
                        data-testid="sso-page-enable"
                      >
                        {busy === "enable" ? (
                          <Loader2 className="animate-spin" />
                        ) : (
                          <Power />
                        )}
                        {config.passwordLoginEnabled ? "Enable" : "Review & enable"}
                      </Button>
                    )}
                    <Button
                      variant="outline"
                      onClick={startTest}
                      disabled={test.kind === "running" || busy !== null}
                      data-testid="sso-page-test"
                    >
                      {test.kind === "running" ? (
                        <Loader2 className="animate-spin" />
                      ) : (
                        <ShieldCheck />
                      )}
                      {test.kind === "running" ? "Waiting for the pop-up…" : "Test sign-in"}
                    </Button>
                    <Button
                      variant="outline"
                      onClick={() => setWizardOpen(true)}
                      disabled={busy !== null}
                    >
                      <Pencil />
                      Edit
                    </Button>
                    <Button
                      variant="ghost"
                      onClick={() => openConfirm("remove")}
                      disabled={busy !== null}
                      className="ml-auto"
                    >
                      <Trash2 className="text-danger" />
                      Review &amp; remove
                    </Button>
                  </div>

                  {enableNeedsTest && !config.enabled && (
                    <p className="text-xs text-muted-foreground">
                      Password sign-in is off in this configuration, so a test
                      sign-in must pass before it can be enabled.
                    </p>
                  )}

                  <p className="text-xs text-muted-foreground">
                    Locked out? Set{" "}
                    <code className="font-mono">APP_SSO_DISABLED=true</code> on the
                    server, or delete the configuration file, to get the password
                    form back.
                  </p>

                  {test.kind === "running" && test.windowGone && (
                    <SsoTestWindowGone onStop={stopTest} />
                  )}
                  {test.kind === "done" && <SsoTestResultPanel result={test.result} />}
                </>
              )}

              {data && (
                <MoreInfo label="How single sign-on works here">
                  <p>
                    The login page sends the browser to your provider, which sends
                    it back with a signed token (the OpenID Connect authorisation
                    code flow, with PKCE). The server checks that token against
                    the provider&apos;s published keys.
                  </p>
                  <p>
                    The email in the token is checked against the allowed domains
                    and addresses. Anyone who passes gets the same 12-hour session
                    as a password sign-in, and the audit log records their email.
                  </p>
                  <p>Signing out of Open Admin does not sign out of the provider.</p>
                  <p>
                    The configuration, client secret included, is kept in{" "}
                    <code className="font-mono break-all">
                      {data.configPath || "sso.json"}
                    </code>
                    , readable only by the account the server runs as. Set{" "}
                    <code className="font-mono">SSO_CONFIG_PATH</code> to keep it
                    somewhere else.
                  </p>
                </MoreInfo>
              )}
            </CardContent>
          </Card>
        )}
      </PageBody>

      <SsoSetupWizard
        open={wizardOpen}
        onOpenChange={setWizardOpen}
        existing={config}
        onSaved={(cfg) => {
          applySaved(cfg);
          void load();
        }}
        onTested={() => void load()}
      />

      <ConfirmActionDialog
        open={confirm === "enable"}
        onOpenChange={closeConfirm}
        title="Enable single sign-on"
        summary="This configuration turns password sign-in off: from now on only accounts your identity provider vouches for, and the allowlist accepts, can sign in."
        tenant={null}
        severity="high"
        confirmPhrase={SSO_ONLY_CONFIRM_PHRASE}
        confirmLabel={dialogError ? "Try again" : "Enable single sign-on"}
        busy={busy === "enable"}
        error={confirm === "enable" ? dialogError : null}
        changes={[
          { label: "Login page", before: "password form", after: `Continue with ${config?.displayName ?? "…"}`, emphasis: true },
          { label: "Password sign-in", before: "on", after: "off" },
          {
            label: "Last test",
            after: config?.lastTest?.ok
              ? `passed as ${config.lastTest.email ?? "unknown"}`
              : "not passed",
          },
          { label: "Recovery", after: "APP_SSO_DISABLED=true on the server" },
        ]}
        onConfirm={() => void setEnabled(true, SSO_ONLY_CONFIRM_PHRASE)}
      />

      <ConfirmActionDialog
        open={confirm === "disable"}
        onOpenChange={closeConfirm}
        title="Disable single sign-on"
        summary="The login page goes back to the password form. The configuration is kept, and can be enabled again."
        tenant={null}
        severity="medium"
        confirmLabel={dialogError ? "Try again" : "Disable single sign-on"}
        busy={busy === "disable"}
        error={confirm === "disable" ? dialogError : null}
        changes={[
          { label: "Login page", before: `Continue with ${config?.displayName ?? "…"}`, after: "password form", emphasis: true },
          { label: "Password sign-in", after: "on" },
          { label: "Signed in this way", after: "Signed out at once, you included if you are" },
        ]}
        onConfirm={() => void setEnabled(false)}
      />

      <ConfirmActionDialog
        open={confirm === "remove"}
        onOpenChange={closeConfirm}
        title="Remove single sign-on"
        summary="Deletes the identity provider configuration from this server. Nothing changes at the provider. Everyone who signed in this way is signed out, and signs in with the Open Admin password from then on."
        tenant={null}
        severity="medium"
        confirmLabel={dialogError ? "Try again" : "Remove configuration"}
        busy={busy === "remove"}
        error={confirm === "remove" ? dialogError : null}
        changes={[
          { label: "Provider", after: preset?.label ?? "" },
          { label: "Issuer", after: config?.issuer ?? "" },
          { label: "Login page", before: config?.enabled ? "single sign-on offered" : "password only", after: "password only" },
        ]}
        onConfirm={() => void remove()}
      />
    </>
  );
}

function Row({
  label,
  value,
  mono,
  action,
  badge,
}: {
  label: string;
  value: string;
  mono?: boolean;
  action?: React.ReactNode;
  /** A status pill shown before the value. */
  badge?: React.ReactNode;
}) {
  return (
    <div className="grid gap-x-4 gap-y-0.5 px-3 py-2 sm:grid-cols-[9.5rem_1fr]">
      <dt className="text-xs text-muted-foreground sm:pt-0.5">{label}</dt>
      <dd className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <span className={cn("min-w-0 break-words", mono && "font-mono text-xs")}>
          {badge}
          {value}
        </span>
        {action}
      </dd>
    </div>
  );
}
