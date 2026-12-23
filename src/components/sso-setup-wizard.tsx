"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Checkbox } from "@/components/ui/checkbox";
import { Separator } from "@/components/ui/separator";
import { MoreInfo } from "@/components/more-info";
import { CopyButton } from "@/components/copy-button";
import { SsoTestResultPanel, SsoTestWindowGone } from "@/components/sso-test-result";
import { cn } from "@/lib/utils";
import {
  SSO_CALLBACK_PATH,
  SSO_PROVIDERS,
  SSO_PROVIDER_PRESETS,
  SSO_ONLY_CONFIRM_PHRASE,
  issuerFamily,
  isLoopbackHost,
  type IssuerCheckResult,
  type PublicSsoConfig,
  type SsoProvider,
  type SsoTestResult,
} from "@/lib/sso-types";
import { discoverIssuer, runSsoTest, saveSsoConfig } from "@/lib/sso-client";
import {
  AlertTriangle,
  AppWindow,
  ArrowLeft,
  ArrowRight,
  Building2,
  Check,
  CheckCircle2,
  ExternalLink,
  KeyRound,
  Loader2,
  PartyPopper,
  ShieldCheck,
  XCircle,
} from "lucide-react";

/**
 * Pop-up wizard that walks an admin through connecting an OpenID Connect
 * identity provider: pick a provider, register the app with it, paste the
 * credentials (with a live discovery check), decide who may sign in, then
 * save, run a real test sign-in, and enable.
 *
 * Nothing goes live until the final step: saving stores the config disabled,
 * and enabling is a separate, deliberate click that — when the password
 * fallback is being turned off — is only offered after a passing test.
 */

type StepId = "provider" | "register" | "credentials" | "access" | "finish";

interface StepDef {
  id: StepId;
  title: string;
  icon: React.ComponentType<{ className?: string }>;
}

const STEPS: StepDef[] = [
  { id: "provider", title: "Provider", icon: Building2 },
  { id: "register", title: "Register app", icon: AppWindow },
  { id: "credentials", title: "Credentials", icon: KeyRound },
  { id: "access", title: "Who can sign in", icon: ShieldCheck },
  { id: "finish", title: "Test & enable", icon: PartyPopper },
];

interface WizardForm {
  provider: SsoProvider;
  displayName: string;
  baseUrl: string;
  issuer: string;
  clientId: string;
  clientSecret: string;
  allowedDomains: string;
  allowedEmails: string;
  allowAnyIdpUser: boolean;
  passwordLoginEnabled: boolean;
}

type DiscoveryState =
  | { kind: "idle" }
  | { kind: "loading"; issuer: string }
  | { kind: "ok"; issuer: string; result: IssuerCheckResult }
  | { kind: "error"; issuer: string; message: string };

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

function currentOrigin(): string {
  return typeof window !== "undefined" ? window.location.origin : "";
}

function formFromExisting(
  existing: PublicSsoConfig | null,
  origin: string
): WizardForm {
  if (!existing) {
    return {
      provider: "google",
      displayName: SSO_PROVIDER_PRESETS.google.label,
      baseUrl: origin,
      issuer: SSO_PROVIDER_PRESETS.google.fixedIssuer ?? "",
      clientId: "",
      clientSecret: "",
      allowedDomains: "",
      allowedEmails: "",
      allowAnyIdpUser: false,
      passwordLoginEnabled: true,
    };
  }
  const baseUrl = existing.redirectUri.endsWith(SSO_CALLBACK_PATH)
    ? existing.redirectUri.slice(0, -SSO_CALLBACK_PATH.length)
    : origin;
  return {
    provider: existing.provider,
    displayName: existing.displayName,
    baseUrl,
    issuer: existing.issuer,
    clientId: existing.clientId,
    // Never sent to the browser; blank means "keep the stored secret".
    clientSecret: "",
    allowedDomains: existing.allowedDomains.join(", "),
    allowedEmails: existing.allowedEmails.join(", "),
    allowAnyIdpUser: existing.allowAnyIdpUser,
    passwordLoginEnabled: existing.passwordLoginEnabled,
  };
}

function deriveRedirectUri(baseUrl: string): { uri: string | null; insecure: boolean } {
  const raw = baseUrl.trim();
  if (!raw) return { uri: null, insecure: false };
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return { uri: null, insecure: false };
    }
    return {
      uri: `${url.origin}${SSO_CALLBACK_PATH}`,
      insecure: url.protocol === "http:" && !isLoopbackHost(url.hostname),
    };
  } catch {
    return { uri: null, insecure: false };
  }
}

function splitEntries(value: string): string[] {
  return value
    .split(/[\s,;]+/)
    .map((v) => v.trim())
    .filter(Boolean);
}

export interface SsoSetupWizardProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Existing configuration to edit, or null to set up from scratch. */
  existing: PublicSsoConfig | null;
  /** Called after every successful save or enable with the stored config. */
  onSaved: (config: PublicSsoConfig) => void;
  /** Called after every test: the server keeps the outcome with the config. */
  onTested?: () => void;
}

export function SsoSetupWizard({
  open,
  onOpenChange,
  existing,
  onSaved,
  onTested,
}: SsoSetupWizardProps) {
  const [step, setStep] = useState<StepId>("provider");
  const [form, setForm] = useState<WizardForm>(() => formFromExisting(existing, ""));
  const [discovery, setDiscovery] = useState<DiscoveryState>({ kind: "idle" });
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saved, setSaved] = useState<PublicSsoConfig | null>(null);
  // The settings as they were when last saved, so the finish step can tell
  // when the form has changed since: enabling acts on what is stored, so a
  // changed form must never be shown as "Saved".
  const [savedKey, setSavedKey] = useState<string | null>(null);
  const [ssoOnlyPhrase, setSsoOnlyPhrase] = useState("");
  const [test, setTest] = useState<TestState>({ kind: "idle" });
  const [enabling, setEnabling] = useState(false);
  const [enableError, setEnableError] = useState<string | null>(null);
  const [wasOpen, setWasOpen] = useState(open);
  // Snapshot create-vs-edit when the dialog opens: `existing` refreshes after
  // the first save, and the title must not flip mid-run.
  const [editing, setEditing] = useState(!!existing);
  const cancelTestRef = useRef<() => void>(() => {});

  // Reset everything whenever the dialog opens (React's "adjust state on prop
  // change" pattern), so a re-opened wizard never shows a previous run.
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) {
      setEditing(!!existing);
      setStep("provider");
      setForm(formFromExisting(existing, currentOrigin()));
      setDiscovery({ kind: "idle" });
      setSaving(false);
      setSaveError(null);
      setSaved(null);
      setSavedKey(null);
      setSsoOnlyPhrase("");
      setTest({ kind: "idle" });
      setEnabling(false);
      setEnableError(null);
    }
  }

  useEffect(() => {
    return () => cancelTestRef.current();
  }, []);

  const stepIndex = STEPS.findIndex((s) => s.id === step);
  const isFirst = stepIndex === 0;
  const isLast = stepIndex === STEPS.length - 1;
  const redirect = useMemo(() => deriveRedirectUri(form.baseUrl), [form.baseUrl]);
  const issuerTrimmed = form.issuer.trim();
  const discoveryOk =
    discovery.kind === "ok" && discovery.issuer === issuerTrimmed;
  // A stored secret belongs to one client at one provider: once the issuer or
  // client ID changes, a new one is required (the server refuses otherwise).
  const clientChanged =
    !!existing &&
    (existing.issuer !== issuerTrimmed || existing.clientId !== form.clientId.trim());
  const hasSecret =
    form.clientSecret.trim() !== "" || (!!existing?.hasClientSecret && !clientChanged);
  const domains = splitEntries(form.allowedDomains);
  const emails = splitEntries(form.allowedEmails);
  const googleIssuer = form.provider === "google" || issuerFamily(issuerTrimmed) === "google";
  const accessOk =
    (form.allowAnyIdpUser && !googleIssuer) ||
    domains.length + emails.length > 0;

  const canContinue: Record<StepId, boolean> = {
    provider: form.displayName.trim().length > 0,
    register: redirect.uri !== null,
    credentials:
      issuerTrimmed.length > 0 &&
      form.clientId.trim().length > 0 &&
      hasSecret &&
      discoveryOk,
    access: accessOk,
    finish: true,
  };

  const completed: Record<StepId, boolean> = {
    provider: canContinue.provider,
    register: canContinue.register,
    credentials: canContinue.credentials,
    access: canContinue.access,
    finish: !!saved,
  };

  function update<K extends keyof WizardForm>(key: K, value: WizardForm[K]) {
    setForm((f) => ({ ...f, [key]: value }));
  }

  function selectProvider(p: SsoProvider) {
    setForm((f) => {
      const prev = SSO_PROVIDER_PRESETS[f.provider];
      const next = SSO_PROVIDER_PRESETS[p];
      const displayName =
        !f.displayName.trim() || f.displayName === prev.label
          ? next.label
          : f.displayName;
      let issuer = f.issuer;
      if (next.fixedIssuer) issuer = next.fixedIssuer;
      else if (prev.fixedIssuer && f.issuer === prev.fixedIssuer) issuer = "";
      return {
        ...f,
        provider: p,
        displayName,
        issuer,
        allowAnyIdpUser: p === "google" ? false : f.allowAnyIdpUser,
      };
    });
    setDiscovery({ kind: "idle" });
  }

  function go(id: StepId) {
    setStep(id);
  }

  function next() {
    if (!isLast && canContinue[step]) go(STEPS[stepIndex + 1].id);
  }

  function back() {
    if (!isFirst) go(STEPS[stepIndex - 1].id);
  }

  async function checkIssuer() {
    const issuer = issuerTrimmed;
    if (!issuer) return;
    setDiscovery({ kind: "loading", issuer });
    try {
      const result = await discoverIssuer(issuer);
      setDiscovery({ kind: "ok", issuer, result });
    } catch (e) {
      setDiscovery({
        kind: "error",
        issuer,
        message: problem(e, "The issuer check failed."),
      });
    }
  }

  // Turning the password fallback off on a LIVE configuration is the one
  // lockout-capable edit, and the server refuses it without a passing test of
  // the saved configuration. So a save keeps the fallback on for now, and the
  // finish step offers the flip as its own action once the test has passed.
  const deferFallbackOff =
    !!existing?.enabled &&
    existing.passwordLoginEnabled &&
    !form.passwordLoginEnabled;

  async function save() {
    if (!redirect.uri) return;
    // A test still running was started against the previous settings; its
    // result must not be shown as a result for these.
    cancelTestRef.current();
    setTest({ kind: "idle" });
    setSaving(true);
    setSaveError(null);
    const key = currentKey;
    try {
      const cfg = await saveSsoConfig({
        provider: form.provider,
        displayName: form.displayName.trim(),
        issuer: issuerTrimmed,
        clientId: form.clientId.trim(),
        clientSecret: form.clientSecret.trim() || undefined,
        redirectUri: redirect.uri,
        allowedDomains: domains,
        allowedEmails: emails,
        allowAnyIdpUser: form.allowAnyIdpUser,
        passwordLoginEnabled: deferFallbackOff ? true : form.passwordLoginEnabled,
        // A fresh setup stays off until the admin enables it deliberately;
        // editing a live config keeps it live.
        enabled: existing?.enabled ?? false,
      });
      setSaved(cfg);
      setSavedKey(key);
      setSsoOnlyPhrase("");
      onSaved(cfg);
    } catch (e) {
      setSaveError(problem(e, "Failed to save"));
    } finally {
      setSaving(false);
    }
  }

  function startTest() {
    cancelTestRef.current();
    setTest({ kind: "running" });
    cancelTestRef.current = runSsoTest(
      (result) => {
        setTest({ kind: "done", result });
        onTested?.();
      },
      () => setTest({ kind: "running", windowGone: true })
    );
  }

  function stopTest() {
    cancelTestRef.current();
    setTest({ kind: "idle" });
  }

  async function applySwitch(
    patch: { enabled: true } | { passwordLoginEnabled: false },
    failure: string
  ) {
    setEnabling(true);
    setEnableError(null);
    try {
      // Going password-free also needs the phrase the person typed; the
      // server checks it.
      const cfg = await saveSsoConfig(
        makesSsoOnly(patch) ? { ...patch, confirm: ssoOnlyPhrase.trim() } : patch
      );
      setSaved(cfg);
      onSaved(cfg);
    } catch (e) {
      setEnableError(problem(e, failure));
    } finally {
      setEnabling(false);
    }
  }

  const enable = () => applySwitch({ enabled: true }, "Failed to enable");
  const turnOffFallback = () =>
    applySwitch(
      { passwordLoginEnabled: false },
      "Failed to turn off password sign-in"
    );

  function handleOpenChange(nextOpen: boolean) {
    if (!nextOpen && (saving || enabling)) return;
    if (!nextOpen) cancelTestRef.current();
    onOpenChange(nextOpen);
  }

  const needsTestBeforeEnable = saved
    ? !saved.passwordLoginEnabled
    : !form.passwordLoginEnabled;
  // Everything a save sends. Changed since the last save means the finish
  // step's actions would act on settings the person isn't looking at. The
  // secret counts by what it is, not by being there: a mistyped one that was
  // corrected after the save looked saved, and the test went on failing.
  const currentKey = JSON.stringify([
    form.provider,
    form.displayName.trim(),
    issuerTrimmed,
    form.clientId.trim(),
    form.clientSecret.trim(),
    redirect.uri,
    domains,
    emails,
    form.allowAnyIdpUser,
    form.passwordLoginEnabled,
  ]);
  const unsavedChanges = !!saved && savedKey !== null && savedKey !== currentKey;
  const testPassed = test.kind === "done" && test.result.ok && !unsavedChanges;

  function makesSsoOnly(patch: { enabled: true } | { passwordLoginEnabled: false }) {
    if (!saved) return false;
    return "enabled" in patch ? !saved.passwordLoginEnabled : saved.enabled;
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange} disablePointerDismissal>
      <DialogContent className="sm:max-w-2xl" data-testid="sso-wizard">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <KeyRound className="size-4 shrink-0 text-primary" />
            {editing ? "Edit single sign-on" : "Set up single sign-on"}
          </DialogTitle>
          <DialogDescription>
            Connect an OpenID Connect identity provider so admins can sign in
            with their organisation account.
          </DialogDescription>
        </DialogHeader>

        <Stepper steps={STEPS} activeStep={step} completed={completed} onSelect={go} />

        <div className="max-h-[55vh] overflow-y-auto pr-1 -mr-1">
          {step === "provider" && (
            <ProviderStep form={form} onSelect={selectProvider} onChange={update} />
          )}
          {step === "register" && (
            <RegisterStep
              form={form}
              redirectUri={redirect.uri}
              insecure={redirect.insecure}
              onChange={update}
            />
          )}
          {step === "credentials" && (
            <CredentialsStep
              form={form}
              keepsSecret={!!existing?.hasClientSecret && !clientChanged}
              secretOutdated={!!existing?.hasClientSecret && clientChanged}
              discovery={discovery}
              discoveryOk={discoveryOk}
              onChange={(key, value) => {
                update(key, value);
                if (key === "issuer") setDiscovery({ kind: "idle" });
              }}
              onCheck={checkIssuer}
            />
          )}
          {step === "access" && (
            <AccessStep form={form} domains={domains} emails={emails} onChange={update} />
          )}
          {step === "finish" && (
            <FinishStep
              form={form}
              existing={existing}
              redirectUri={redirect.uri}
              domains={domains}
              emails={emails}
              saving={saving}
              saveError={saveError}
              saved={saved}
              onSave={save}
              test={test}
              onTest={startTest}
              onStopTest={stopTest}
              enabling={enabling}
              enableError={enableError}
              onEnable={enable}
              deferFallbackOff={deferFallbackOff}
              onTurnOffFallback={turnOffFallback}
              needsTestBeforeEnable={needsTestBeforeEnable}
              testPassed={testPassed}
              unsavedChanges={unsavedChanges}
              ssoOnlyPhrase={ssoOnlyPhrase}
              onSsoOnlyPhrase={setSsoOnlyPhrase}
              clientChanged={clientChanged}
            />
          )}
        </div>

        <DialogFooter className="flex-row justify-between sm:justify-between">
          <Button
            variant="outline"
            onClick={back}
            disabled={isFirst || saving || enabling || test.kind === "running"}
          >
            <ArrowLeft />
            Back
          </Button>
          {isLast ? (
            <Button onClick={() => handleOpenChange(false)} disabled={saving || enabling}>
              {saved ? "Done" : "Close"}
            </Button>
          ) : (
            <Button onClick={next} disabled={!canContinue[step]} data-testid="sso-wizard-next">
              Continue
              <ArrowRight />
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Pieces
// ---------------------------------------------------------------------------

function Stepper({
  steps,
  activeStep,
  completed,
  onSelect,
}: {
  steps: StepDef[];
  activeStep: StepId;
  completed: Record<StepId, boolean>;
  onSelect: (id: StepId) => void;
}) {
  const activeIdx = steps.findIndex((s) => s.id === activeStep);
  return (
    <nav aria-label="Setup progress">
      <ol className="flex items-start">
        {steps.map((s, idx) => {
          const isActive = s.id === activeStep;
          const isDone = completed[s.id] && !isActive;
          // Only already-reached steps are clickable, so the gating on
          // Continue can't be skipped by jumping ahead.
          const reachable = idx <= activeIdx;
          const Icon = s.icon;
          return (
            <li key={s.id} className="relative min-w-0 flex-1">
              {idx > 0 && (
                // The line from the step before, between the two circles.
                <span
                  aria-hidden
                  className={cn(
                    "absolute top-[1.125rem] right-1/2 left-[-50%] mx-5 h-px",
                    idx <= activeIdx ? "bg-success/60" : "bg-border"
                  )}
                />
              )}
              <button
                type="button"
                onClick={() => reachable && onSelect(s.id)}
                disabled={!reachable}
                aria-current={isActive ? "step" : undefined}
                className={cn(
                  "flex w-full flex-col items-center gap-1.5 rounded-lg px-1 py-1.5 text-center outline-none transition-colors focus-visible:ring-3 focus-visible:ring-ring/40",
                  isActive
                    ? "text-foreground"
                    : reachable
                    ? "text-muted-foreground hover:text-foreground"
                    : "cursor-default text-muted-foreground/60"
                )}
              >
                <span
                  className={cn(
                    "flex size-6 shrink-0 items-center justify-center rounded-full border",
                    isActive
                      ? "border-primary bg-primary text-primary-foreground"
                      : isDone
                      ? "border-success bg-success text-primary-foreground"
                      : "border-border bg-background"
                  )}
                >
                  {isDone ? <Check className="size-3" /> : <Icon className="size-3" />}
                </span>
                <span
                  className={cn(
                    "sr-only text-xs leading-tight text-balance sm:not-sr-only",
                    isActive ? "font-semibold" : "font-medium"
                  )}
                >
                  {s.title}
                </span>
              </button>
            </li>
          );
        })}
      </ol>
    </nav>
  );
}

function Hint({ children }: { children: React.ReactNode }) {
  return <p className="text-xs text-muted-foreground">{children}</p>;
}

function Warning({ children }: { children: React.ReactNode }) {
  return (
    <Alert variant="warning">
      <AlertTriangle />
      <AlertDescription>{children}</AlertDescription>
    </Alert>
  );
}

function Problem({ children }: { children: React.ReactNode }) {
  return (
    <Alert variant="destructive">
      <XCircle />
      <AlertDescription className="break-words">{children}</AlertDescription>
    </Alert>
  );
}

function ProviderStep({
  form,
  onSelect,
  onChange,
}: {
  form: WizardForm;
  onSelect: (p: SsoProvider) => void;
  onChange: <K extends keyof WizardForm>(key: K, value: WizardForm[K]) => void;
}) {
  return (
    <div className="space-y-4">
      <div
        role="group"
        aria-label="Identity provider"
        className="grid gap-2.5 sm:grid-cols-2"
      >
        {SSO_PROVIDERS.map((p) => {
          const preset = SSO_PROVIDER_PRESETS[p];
          const selected = form.provider === p;
          return (
            <button
              key={p}
              type="button"
              onClick={() => onSelect(p)}
              aria-pressed={selected}
              data-testid={`sso-provider-${p}`}
              className={cn(
                "rounded-lg border p-3 text-left outline-none transition-colors focus-visible:ring-3 focus-visible:ring-ring/40",
                selected
                  ? "border-primary bg-primary/5 ring-1 ring-primary/40"
                  : "hover:bg-muted/60"
              )}
            >
              <p className="flex items-center justify-between gap-2 text-sm font-semibold">
                {preset.label}
                {selected && <Check className="size-3.5 shrink-0 text-primary" />}
              </p>
              <p className="mt-1 text-xs text-muted-foreground">{preset.blurb}</p>
            </button>
          );
        })}
      </div>
      <div className="space-y-2">
        <Label htmlFor="sso-display-name">Login button label</Label>
        <Input
          id="sso-display-name"
          value={form.displayName}
          onChange={(e) => onChange("displayName", e.target.value)}
          maxLength={40}
        />
        <Hint>
          Shown on the login page as &ldquo;Continue with{" "}
          {form.displayName.trim() || "…"}&rdquo;.
        </Hint>
      </div>
    </div>
  );
}

function RegisterStep({
  form,
  redirectUri,
  insecure,
  onChange,
}: {
  form: WizardForm;
  redirectUri: string | null;
  insecure: boolean;
  onChange: <K extends keyof WizardForm>(key: K, value: WizardForm[K]) => void;
}) {
  const preset = SSO_PROVIDER_PRESETS[form.provider];
  return (
    <div className="space-y-4">
      <ol className="space-y-2">
        {preset.steps.map((text, i) => (
          <li key={i} className="flex gap-3 text-sm">
            <span className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full bg-primary/10 text-[11px] font-semibold text-primary">
              {i + 1}
            </span>
            <span className="text-muted-foreground">{text}</span>
          </li>
        ))}
      </ol>

      {preset.consoleUrl && (
        <a
          href={preset.consoleUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1.5 text-xs font-medium text-primary underline underline-offset-2"
        >
          {preset.consoleLabel}
          <ExternalLink className="size-3.5" />
        </a>
      )}

      <div className="space-y-2">
        <Label htmlFor="sso-base-url">Open Admin base URL</Label>
        <Input
          id="sso-base-url"
          value={form.baseUrl}
          onChange={(e) => onChange("baseUrl", e.target.value)}
          placeholder="https://admin.example.com"
          className="font-mono"
          spellCheck={false}
        />
        <Hint>
          The address people use to reach Open Admin. Behind a reverse proxy,
          use the public address.
        </Hint>
      </div>

      <div className="space-y-2">
        <p className="text-[13px] leading-none font-medium text-foreground/90">
          Redirect URI to register
        </p>
        <div className="flex items-center gap-2 rounded-lg border bg-muted/40 px-3 py-2">
          <code
            className={cn(
              "flex-1 font-mono text-xs break-all",
              !redirectUri && "text-muted-foreground"
            )}
            data-testid="sso-redirect-uri"
          >
            {redirectUri ?? "Enter a valid base URL above"}
          </code>
          {redirectUri && <CopyButton value={redirectUri} />}
        </div>
      </div>

      {insecure && (
        <Warning>
          That base URL is plain http. Most providers only accept https
          redirect URIs (localhost is the usual exception), and sessions over
          http are exposed on the network.
        </Warning>
      )}

      {preset.notes.map((note, i) => (
        <Hint key={i}>{note}</Hint>
      ))}
    </div>
  );
}

function CredentialsStep({
  form,
  keepsSecret,
  secretOutdated,
  discovery,
  discoveryOk,
  onChange,
  onCheck,
}: {
  form: WizardForm;
  /** The stored secret stays in use when none is typed. */
  keepsSecret: boolean;
  /** There is a stored secret, for another client ID or issuer. */
  secretOutdated: boolean;
  discovery: DiscoveryState;
  discoveryOk: boolean;
  onChange: <K extends keyof WizardForm>(key: K, value: WizardForm[K]) => void;
  onCheck: () => void;
}) {
  const preset = SSO_PROVIDER_PRESETS[form.provider];
  const loading = discovery.kind === "loading";
  const canCheck = !!form.issuer.trim() && !loading;
  return (
    <div className="space-y-4">
      <div className="space-y-2">
        <Label htmlFor="sso-issuer">
          Issuer URL <span className="text-danger">*</span>
        </Label>
        <div className="flex gap-2">
          <Input
            id="sso-issuer"
            value={form.issuer}
            onChange={(e) => onChange("issuer", e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && canCheck) onCheck();
            }}
            placeholder={preset.issuerPlaceholder}
            disabled={!!preset.fixedIssuer}
            className="font-mono"
            spellCheck={false}
          />
          <Button
            type="button"
            variant="secondary"
            onClick={onCheck}
            disabled={!canCheck}
            data-testid="sso-check-issuer"
          >
            {loading ? <Loader2 className="animate-spin" /> : <ShieldCheck />}
            Check issuer
          </Button>
        </div>
        <Hint>{preset.issuerHint}</Hint>
      </div>

      {discovery.kind === "error" && <Problem>{discovery.message}</Problem>}
      {discovery.kind === "ok" && (
        <DiscoveryPanel result={discovery.result} stale={!discoveryOk} />
      )}
      {discovery.kind === "idle" && (
        <Hint>Run the issuer check to continue.</Hint>
      )}

      <div className="space-y-2">
        <Label htmlFor="sso-client-id">
          Client ID <span className="text-danger">*</span>
        </Label>
        <Input
          id="sso-client-id"
          value={form.clientId}
          onChange={(e) => onChange("clientId", e.target.value)}
          className="font-mono"
          autoComplete="off"
          spellCheck={false}
        />
      </div>

      <div className="space-y-2">
        <Label htmlFor="sso-client-secret">
          Client secret{" "}
          {keepsSecret ? (
            <span className="font-normal text-muted-foreground">(stored)</span>
          ) : (
            <span className="text-danger">*</span>
          )}
        </Label>
        <Input
          id="sso-client-secret"
          type="password"
          value={form.clientSecret}
          onChange={(e) => onChange("clientSecret", e.target.value)}
          placeholder={keepsSecret ? "Leave blank to keep the current secret" : ""}
          className="font-mono"
          autoComplete="new-password"
        />
        <Hint>
          {secretOutdated && !form.clientSecret.trim()
            ? "The issuer or client ID has changed, and the stored secret belongs to the old one. Enter the secret for this client to continue."
            : "Kept on the server and never shown again."}
        </Hint>
      </div>
    </div>
  );
}

function DiscoveryPanel({
  result,
  stale,
}: {
  result: IssuerCheckResult;
  stale: boolean;
}) {
  return (
    <Alert variant={stale ? "warning" : "success"} data-testid="sso-discovery">
      {stale ? <AlertTriangle /> : <CheckCircle2 />}
      <AlertTitle>
        {stale
          ? "The issuer has changed since this check. Run it again."
          : "The provider answered at this issuer"}
      </AlertTitle>
      <AlertDescription className="space-y-2">
        {result.warnings.length > 0 && (
          <ul className="space-y-1 text-warning-fg">
            {result.warnings.map((w, i) => (
              <li key={i}>{w}</li>
            ))}
          </ul>
        )}
        <MoreInfo label="What it reported">
          <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
            <dt>Issuer</dt>
            <dd className="font-mono break-all text-foreground/80">{result.issuer}</dd>
            <dt>Authorisation</dt>
            <dd className="font-mono break-all text-foreground/80">
              {result.authorizationEndpoint}
            </dd>
            <dt>Token</dt>
            <dd className="font-mono break-all text-foreground/80">{result.tokenEndpoint}</dd>
            <dt>Keys</dt>
            <dd className="font-mono break-all text-foreground/80">{result.jwksUri}</dd>
            <dt>PKCE</dt>
            <dd className="text-foreground/80">
              {result.pkceAdvertised === null
                ? "Not advertised"
                : result.pkceAdvertised
                ? "S256 supported"
                : "S256 not listed"}
            </dd>
          </dl>
        </MoreInfo>
      </AlertDescription>
    </Alert>
  );
}

function AccessStep({
  form,
  domains,
  emails,
  onChange,
}: {
  form: WizardForm;
  domains: string[];
  emails: string[];
  onChange: <K extends keyof WizardForm>(key: K, value: WizardForm[K]) => void;
}) {
  const isGoogle = form.provider === "google" || issuerFamily(form.issuer.trim()) === "google";
  return (
    <div className="space-y-4">
      <p className="text-sm">
        Everyone who can sign in here has full admin access.
      </p>

      <div className="space-y-2">
        <Label htmlFor="sso-domains">Allowed email domains</Label>
        <Textarea
          id="sso-domains"
          rows={2}
          value={form.allowedDomains}
          onChange={(e) => onChange("allowedDomains", e.target.value)}
          placeholder="example.com, example.org"
          className="min-h-0 font-mono"
          spellCheck={false}
        />
        <Hint>
          Anyone whose verified email is at one of these domains. Separate
          entries with commas or new lines.
          {domains.length > 0 && ` ${domains.length} domain${domains.length === 1 ? "" : "s"} listed.`}
        </Hint>
      </div>

      <div className="space-y-2">
        <Label htmlFor="sso-emails">Allowed email addresses</Label>
        <Textarea
          id="sso-emails"
          rows={2}
          value={form.allowedEmails}
          onChange={(e) => onChange("allowedEmails", e.target.value)}
          placeholder="alice@example.com"
          className="min-h-0 font-mono"
          spellCheck={false}
        />
        <Hint>
          Individual accounts, for people outside the domains above.
          {emails.length > 0 && ` ${emails.length} address${emails.length === 1 ? "" : "es"} listed.`}
        </Hint>
      </div>

      {isGoogle ? (
        <Hint>
          Google accounts are public, so at least one domain or address is
          required for this provider.
        </Hint>
      ) : (
        <label className="flex cursor-pointer items-start gap-2.5 text-sm">
          <Checkbox
            className="mt-0.5"
            checked={form.allowAnyIdpUser}
            onChange={(e) => onChange("allowAnyIdpUser", e.target.checked)}
          />
          <span>
            Allow any account this provider authenticates
            <span className="block text-xs text-muted-foreground">
              Only safe when the provider itself limits who is assigned to the
              application.
            </span>
          </span>
        </label>
      )}

      {!isGoogle && !form.allowAnyIdpUser && domains.length + emails.length === 0 && (
        <Hint>Add at least one domain or address, or allow any provider account.</Hint>
      )}

      <Separator />

      <label className="flex cursor-pointer items-start gap-2.5 text-sm">
        <Checkbox
          className="mt-0.5"
          checked={form.passwordLoginEnabled}
          onChange={(e) => onChange("passwordLoginEnabled", e.target.checked)}
          data-testid="sso-password-fallback"
        />
        <span>
          Keep password sign-in as a fallback
          <span className="block text-xs text-muted-foreground">
            Recommended. The password form stays on the login page beside the
            single sign-on button.
          </span>
        </span>
      </label>

      {!form.passwordLoginEnabled && (
        <Warning>
          Password sign-in is turned off for everyone as soon as single sign-on
          is enabled. A test sign-in must pass first. If you are locked out,
          set <code className="font-mono">APP_SSO_DISABLED=true</code> on the
          server.
        </Warning>
      )}
    </div>
  );
}

function FinishStep({
  form,
  existing,
  redirectUri,
  domains,
  emails,
  saving,
  saveError,
  saved,
  onSave,
  test,
  onTest,
  onStopTest,
  enabling,
  enableError,
  onEnable,
  deferFallbackOff,
  onTurnOffFallback,
  needsTestBeforeEnable,
  testPassed,
  unsavedChanges,
  ssoOnlyPhrase,
  onSsoOnlyPhrase,
  clientChanged,
}: {
  form: WizardForm;
  existing: PublicSsoConfig | null;
  redirectUri: string | null;
  domains: string[];
  emails: string[];
  saving: boolean;
  saveError: string | null;
  saved: PublicSsoConfig | null;
  onSave: () => void;
  test: TestState;
  onTest: () => void;
  onStopTest: () => void;
  enabling: boolean;
  enableError: string | null;
  onEnable: () => void;
  /** Editing a live config and turning its password fallback off. */
  deferFallbackOff: boolean;
  onTurnOffFallback: () => void;
  needsTestBeforeEnable: boolean;
  testPassed: boolean;
  /** The form differs from what was last saved. */
  unsavedChanges: boolean;
  ssoOnlyPhrase: string;
  onSsoOnlyPhrase: (value: string) => void;
  /** The issuer or client ID differs from the stored configuration. */
  clientChanged: boolean;
}) {
  const preset = SSO_PROVIDER_PRESETS[form.provider];
  // Label, value, and whether the value is something typed in (shown in the
  // code font) or a plain word.
  const rows: Array<[string, string, boolean]> = [
    ["Provider", preset.label, false],
    ["Login button", `Continue with ${form.displayName.trim()}`, false],
    ["Issuer", form.issuer.trim(), true],
    ["Client ID", form.clientId.trim(), true],
    [
      "Client secret",
      form.clientSecret.trim()
        ? "•••••••• (new)"
        : existing?.hasClientSecret && !clientChanged
        ? "•••••••• (unchanged)"
        : "Missing: the issuer or client ID changed",
      false,
    ],
    ["Redirect URI", redirectUri ?? "Invalid", !!redirectUri],
    ["Allowed domains", domains.length ? domains.join(", ") : "None", domains.length > 0],
    ["Allowed addresses", emails.length ? emails.join(", ") : "None", emails.length > 0],
    ["Any provider account", form.allowAnyIdpUser ? "Allowed" : "Not allowed", false],
    [
      "Password sign-in",
      deferFallbackOff
        ? "On until a test passes, then off"
        : form.passwordLoginEnabled
        ? "On"
        : "Off (single sign-on only)",
      false,
    ],
  ];
  const enableBlocked = needsTestBeforeEnable && !testPassed;
  // Live config whose password fallback should end up off but is on in what
  // was stored: either the save deferred it, or the server turned it back on
  // because who can sign in changed. The flip is offered here, after a
  // passing test, instead of riding along with the save.
  const fallbackFlipPending =
    !!saved?.enabled && saved.passwordLoginEnabled && !form.passwordLoginEnabled;
  const serverReenabledFallback =
    fallbackFlipPending && !deferFallbackOff && existing?.enabled && !existing.passwordLoginEnabled;
  const phraseOk = ssoOnlyPhrase.trim() === SSO_ONLY_CONFIRM_PHRASE;
  const phraseInput = (
    <div className="space-y-2">
      <Label htmlFor="sso-only-phrase">
        <span>
          Type{" "}
          <code className="rounded bg-muted px-1 py-0.5 font-mono">
            {SSO_ONLY_CONFIRM_PHRASE}
          </code>{" "}
          to turn password sign-in off
        </span>
      </Label>
      <Input
        id="sso-only-phrase"
        value={ssoOnlyPhrase}
        onChange={(e) => onSsoOnlyPhrase(e.target.value)}
        placeholder={SSO_ONLY_CONFIRM_PHRASE}
        className="max-w-56 font-mono"
        autoComplete="off"
        spellCheck={false}
      />
    </div>
  );

  return (
    <div className="space-y-4">
      <dl className="divide-y rounded-lg border text-sm">
        {rows.map(([label, value, mono]) => (
          <div
            key={label}
            className="grid gap-x-4 gap-y-0.5 px-3 py-1.5 sm:grid-cols-[9.5rem_1fr]"
          >
            <dt className="text-xs text-muted-foreground sm:pt-0.5">{label}</dt>
            <dd className={cn("min-w-0 break-words", mono && "font-mono text-xs sm:pt-0.5")}>
              {value}
            </dd>
          </div>
        ))}
      </dl>

      <Hint>
        {existing?.enabled
          ? "Single sign-on is live: saving applies these settings at once."
          : "Saving keeps single sign-on off until you enable it below."}
      </Hint>
      {saveError && <Problem>{saveError}</Problem>}
      <div className="flex flex-wrap items-center gap-3">
        <Button onClick={onSave} disabled={saving || !redirectUri} data-testid="sso-save">
          {saving ? <Loader2 className="animate-spin" /> : <Check />}
          {saved ? "Save again" : existing ? "Save changes" : "Save configuration"}
        </Button>
        {saved && !unsavedChanges && (
          <span className="inline-flex items-center gap-1 text-xs text-success-fg">
            <CheckCircle2 className="size-3.5" />
            {saved.enabled
              ? "Saved. Single sign-on is live."
              : "Saved. Not enabled yet."}
          </span>
        )}
        {unsavedChanges && (
          <span className="text-xs text-warning-fg" data-testid="sso-unsaved">
            Changed since you saved. Save again before testing or enabling.
          </span>
        )}
      </div>

      <Separator />

      <div className="space-y-2">
        <Hint>
          The test opens a pop-up, signs in with{" "}
          {form.displayName.trim() || preset.label} and shows who came back.
          {!saved && " Save first."}
        </Hint>
        <Button
          variant="outline"
          onClick={onTest}
          disabled={!saved || unsavedChanges || test.kind === "running"}
          data-testid="sso-test"
        >
          {test.kind === "running" ? <Loader2 className="animate-spin" /> : <KeyRound />}
          {test.kind === "running" ? "Waiting for the pop-up…" : "Test sign-in"}
        </Button>
        {test.kind === "running" && test.windowGone && <SsoTestWindowGone onStop={onStopTest} />}
        {test.kind === "done" && !unsavedChanges && <SsoTestResultPanel result={test.result} />}
      </div>

      <Separator />

      <div className="space-y-2">
        {fallbackFlipPending ? (
          <>
            <Hint>
              {serverReenabledFallback
                ? "Because the provider or who can sign in changed, password sign-in was turned back on so nobody is locked out by untested settings. "
                : ""}
              {testPassed
                ? "The test passed with the saved configuration, so password sign-in can now be turned off."
                : "Single sign-on is live with the password form still on. Once the test sign-in passes, password sign-in can be turned off."}
            </Hint>
            {testPassed && !unsavedChanges && phraseInput}
            {enableError && <Problem>{enableError}</Problem>}
            <Button
              onClick={onTurnOffFallback}
              disabled={enabling || !testPassed || unsavedChanges || !phraseOk}
              data-testid="sso-fallback-off"
            >
              {enabling ? <Loader2 className="animate-spin" /> : <ShieldCheck />}
              Turn off password sign-in
            </Button>
          </>
        ) : saved?.enabled ? (
          <Alert variant="success">
            <CheckCircle2 />
            <AlertDescription>
              Single sign-on is enabled. The login page now offers
              &ldquo;Continue with {saved.displayName}&rdquo;
              {saved.passwordLoginEnabled
                ? " alongside the password form."
                : " and password sign-in is turned off."}
            </AlertDescription>
          </Alert>
        ) : (
          <>
            {enableBlocked ? (
              <Hint>
                Password sign-in is being turned off, so a test sign-in must
                pass before enabling.
              </Hint>
            ) : (
              !testPassed && (
                <Hint>Enable now, or run the test first (recommended).</Hint>
              )
            )}
            {saved && !saved.passwordLoginEnabled && !enableBlocked && !unsavedChanges && phraseInput}
            {enableError && <Problem>{enableError}</Problem>}
            <Button
              onClick={onEnable}
              disabled={
                !saved ||
                enabling ||
                enableBlocked ||
                unsavedChanges ||
                (!saved.passwordLoginEnabled && !phraseOk)
              }
              data-testid="sso-enable"
            >
              {enabling ? <Loader2 className="animate-spin" /> : <ShieldCheck />}
              Enable single sign-on
            </Button>
          </>
        )}
      </div>
    </div>
  );
}
