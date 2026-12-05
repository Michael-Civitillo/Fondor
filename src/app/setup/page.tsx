"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { notifyTenantsChanged } from "@/lib/tenant-client";
import Link from "next/link";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { CopyButton } from "@/components/copy-button";
import { PageBody, PageHeader } from "@/components/page-header";
import { MoreInfo } from "@/components/more-info";
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  Building2,
  Check,
  CheckCircle2,
  Cloud,
  Download,
  ExternalLink,
  KeyRound,
  Loader2,
  PartyPopper,
  Rocket,
  Terminal,
  XCircle,
} from "lucide-react";
import { buttonVariants } from "@/components/ui/button";
import { SsoSetupWizard } from "@/components/sso-setup-wizard";
import { loadSsoConfig } from "@/lib/sso-client";
import { SSO_PROVIDER_PRESETS, type PublicSsoConfig } from "@/lib/sso-types";
import { cn } from "@/lib/utils";
import {
  TENANT_COLORS,
  TENANT_COLOR_CLASSES,
  type TenantColor,
} from "@/lib/tenants";
import {
  ScopePreflightPanel,
  type PreflightState,
} from "@/components/scope-preflight-panel";
import type { PreflightResult } from "@/lib/preflight";
import { REQUIRED_APIS, REQUIRED_SCOPES } from "@/lib/required-scopes";

type StepId =
  | "welcome"
  | "install"
  | "service-account"
  | "tenant"
  | "sso"
  | "verify";

interface StepDef {
  id: StepId;
  title: string;
  short: string;
  icon: React.ComponentType<{ className?: string }>;
}

const STEPS: StepDef[] = [
  { id: "welcome", title: "Welcome", short: "Start", icon: Rocket },
  { id: "install", title: "Install the CLI", short: "Install", icon: Terminal },
  {
    id: "service-account",
    title: "Set up a service account",
    short: "Account",
    icon: Cloud,
  },
  { id: "tenant", title: "Add your first tenant", short: "Tenant", icon: Building2 },
  { id: "sso", title: "Single sign-on", short: "Sign-in", icon: KeyRound },
  { id: "verify", title: "Verify and finish", short: "Verify", icon: PartyPopper },
];

interface GwsStatus {
  installed: boolean;
  version?: string;
  authenticated: boolean;
  bin?: string;
  error?: string;
  /** True in the packaged desktop build, where the gws CLI is optional. */
  packaged?: boolean;
}

interface TenantForm {
  name: string;
  color: TenantColor;
  credentialsFile: string;
  adminEmail: string;
  geminiApiKey: string;
}

const defaultTenantForm = (): TenantForm => ({
  name: "Production",
  color: "blue",
  credentialsFile: "",
  adminEmail: "",
  geminiApiKey: "",
});

const SCOPE_LIST = REQUIRED_SCOPES.map((s) => s.scope);

export default function SetupPage() {
  const router = useRouter();
  const [activeStep, setActiveStep] = useState<StepId>("welcome");
  // Which step to open on is not known until the first status answer: someone
  // with a tenant already is here to check on things, not to be welcomed.
  const [opened, setOpened] = useState(false);
  const openedRef = useRef(false);
  const [status, setStatus] = useState<GwsStatus | null>(null);
  const [statusLoading, setStatusLoading] = useState(true);
  const [tenantForm, setTenantForm] = useState<TenantForm>(defaultTenantForm());
  const [createdTenantId, setCreatedTenantId] = useState<string | null>(null);
  const [createdTenantName, setCreatedTenantName] = useState<string | null>(null);
  // A Gemini key went in with the tenant; the field itself is blanked once
  // saved, so this is what says so.
  const [geminiSaved, setGeminiSaved] = useState(false);
  const [savingTenant, setSavingTenant] = useState(false);
  const [tenantError, setTenantError] = useState<string | null>(null);
  const [verifying, setVerifying] = useState(false);
  const [tenantCount, setTenantCount] = useState<number>(0);
  // The server's active tenant, for an operator re-visiting the wizard with
  // tenants already configured: the Verify step checks that one.
  const [activeTenant, setActiveTenant] = useState<{
    id: string;
    name: string;
  } | null>(null);
  const [scopePreflight, setScopePreflight] = useState<PreflightState | null>(
    null
  );
  // Single sign-on state for the optional SSO step: the stored (public)
  // configuration, and whether its setup wizard is open.
  const [ssoConfig, setSsoConfig] = useState<PublicSsoConfig | null>(null);
  const [ssoWizardOpen, setSsoWizardOpen] = useState(false);
  const [finishing, setFinishing] = useState(false);

  const refreshStatus = useCallback(async () => {
    setStatusLoading(true);
    try {
      const [s, t] = await Promise.all([
        // The operator just installed or signed in and clicked Re-check:
        // bypass the server's short status cache.
        fetch("/api/gws/status?fresh=1")
          .then((r) => r.json())
          .catch(() => ({ installed: false, authenticated: false } as GwsStatus)),
        fetch("/api/tenants")
          .then((r) => r.json())
          .then((d) => {
            const tenants: Array<{ id?: unknown; name?: unknown }> = Array.isArray(
              d?.tenants
            )
              ? d.tenants
              : [];
            const active = tenants.find((x) => x.id === d?.activeTenantId);
            return {
              count: tenants.length,
              active:
                active && typeof active.id === "string"
                  ? {
                      id: active.id,
                      name: typeof active.name === "string" ? active.name : active.id,
                    }
                  : null,
            };
          })
          .catch(() => ({ count: 0, active: null })),
      ]);
      setStatus(s);
      setTenantCount(t.count);
      setActiveTenant(t.active);
      if (!openedRef.current) {
        openedRef.current = true;
        if (t.count > 0) setActiveStep("verify");
        setOpened(true);
      }
    } finally {
      setStatusLoading(false);
    }
  }, []);

  useEffect(() => {
    void refreshStatus();
    // Seed the SSO step for operators re-visiting the wizard.
    let cancelled = false;
    loadSsoConfig()
      .then((d) => {
        if (!cancelled) setSsoConfig(d.config);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [refreshStatus]);

  /**
   * Leaving the wizard through any "done" affordance records completion, so
   * the first-launch prompt stops offering itself. Best-effort: a failed
   * write just means the wizard is offered again next launch.
   */
  const finishOnboarding = useCallback(async () => {
    setFinishing(true);
    try {
      await fetch("/api/config/onboarding", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ completed: true }),
      });
    } catch {
      // Best-effort — see above.
    } finally {
      router.push("/");
    }
  }, [router]);

  const stepIndex = STEPS.findIndex((s) => s.id === activeStep);
  const isFirst = stepIndex === 0;
  const isLast = stepIndex === STEPS.length - 1;

  function go(id: StepId) {
    setActiveStep(id);
    if (typeof window !== "undefined") {
      window.scrollTo({ top: 0, behavior: "smooth" });
    }
  }

  function next() {
    if (!isLast) go(STEPS[stepIndex + 1].id);
  }

  function back() {
    if (!isFirst) go(STEPS[stepIndex - 1].id);
  }

  // A tenant exists, made here or before: the steps after "tenant" need one.
  const hasTenant = !!createdTenantId || tenantCount > 0;
  // The tenant the Verify step checks: the one just added, else the active one.
  const verifyTenant = createdTenantId
    ? { id: createdTenantId, name: createdTenantName ?? tenantForm.name }
    : activeTenant;
  const connectionOk =
    scopePreflight?.kind === "ok" &&
    scopePreflight.data.results.every((r) => r.authorized);

  // Step-level "can the user move on?" gate.
  const canContinue = useMemo(() => {
    // A tenant added in this session OR one that already exists both satisfy
    // the step — operators re-visiting onboarding with tenants configured
    // shouldn't be forced to create a duplicate just to proceed.
    if (activeStep === "tenant") {
      return !!createdTenantId || (tenantCount ?? 0) > 0;
    }
    return true;
  }, [activeStep, createdTenantId, tenantCount]);

  async function handleAddTenant() {
    setTenantError(null);
    if (!tenantForm.name.trim()) return setTenantError("Display name is required");
    if (!tenantForm.adminEmail.trim())
      return setTenantError("Admin email is required");
    if (!tenantForm.credentialsFile.trim())
      return setTenantError("Service account JSON path is required");

    setSavingTenant(true);
    try {
      const res = await fetch("/api/tenants", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: tenantForm.name.trim(),
          color: tenantForm.color,
          credentialsFile: tenantForm.credentialsFile.trim(),
          adminEmail: tenantForm.adminEmail.trim(),
          geminiApiKey: tenantForm.geminiApiKey.trim() || undefined,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setTenantError(data?.error ?? "Failed to add tenant");
        return;
      }
      const newId: string | undefined = data?.tenant?.id;
      if (newId) {
        // If this is the first tenant the server already activated it on add.
        // For safety, explicitly activate so subsequent verify uses the right one.
        await fetch(`/api/tenants/${newId}/activate`, { method: "POST" }).catch(
          () => null
        );
        setCreatedTenantId(newId);
        setCreatedTenantName(
          typeof data?.tenant?.name === "string"
            ? data.tenant.name
            : tenantForm.name.trim()
        );
        // The key is saved with the tenant: don't keep it in page state.
        setGeminiSaved(!!tenantForm.geminiApiKey.trim());
        setTenantForm((f) => ({ ...f, geminiApiKey: "" }));
        // A check of another tenant says nothing about this one.
        setScopePreflight(null);
        // Tell the persistent sidebar switcher to refetch so it shows the new
        // tenant instead of the "Add a tenant" placeholder until a full reload.
        notifyTenantsChanged();
      }
      await refreshStatus();
    } catch {
      setTenantError("Network error — tenant not saved");
    } finally {
      setSavingTenant(false);
    }
  }

  // `fresh` skips the server's short per-tenant cache: a re-check means the
  // operator just fixed something in Admin Console and needs the real answer.
  async function handleScopeCheck(fresh = false) {
    const target = verifyTenant;
    if (!target) return;
    setScopePreflight({ kind: "loading" });
    try {
      const res = await fetch(
        `/api/admin/preflight-scopes?tenantId=${encodeURIComponent(
          target.id
        )}${fresh ? "&fresh=1" : ""}`,
        { headers: { "x-tenant-id": target.id } }
      );
      const json = await res.json();
      if (!res.ok || !json.success) {
        setScopePreflight({
          kind: "error",
          message: json.error ?? "Preflight failed",
        });
        return;
      }
      setScopePreflight({
        kind: "ok",
        data: json.data as PreflightResult,
      });
    } catch (e) {
      setScopePreflight({
        kind: "error",
        message: e instanceof Error ? e.message : "Network error",
      });
    }
  }

  /**
   * "Can Open Admin talk to the tenant?" is answered by asking Google for a
   * token for every scope the tenant's service account is meant to have —
   * the same check as the Tenants page. Whether the gws CLI answers is a
   * separate, optional fact, refreshed alongside.
   */
  async function handleConnectionCheck() {
    if (!verifyTenant) return;
    setVerifying(true);
    try {
      await Promise.all([
        handleScopeCheck(true),
        status?.packaged
          ? Promise.resolve()
          : fetch("/api/gws/status?fresh=1")
              .then((r) => r.json())
              .then((d: GwsStatus) => setStatus(d))
              .catch(() => {}),
      ]);
    } finally {
      setVerifying(false);
    }
  }

  return (
    <>
      <PageHeader
        title="Setup"
        description="Connect this app to your Google Workspace, one step at a time."
      />

      <PageBody width="narrow">
        <Stepper
          steps={STEPS}
          activeStep={activeStep}
          onSelect={(id) => go(id)}
          completed={{
            welcome: true,
            install: !!status?.installed,
            "service-account": hasTenant,
            tenant: hasTenant,
            sso: !!ssoConfig?.enabled,
            verify: connectionOk,
          }}
          // Like Continue, the stepper doesn't go past "tenant" without one:
          // there is nothing to sign in to or verify yet.
          locked={
            hasTenant
              ? {}
              : {
                  sso: "Add a tenant first",
                  verify: "Add a tenant first",
                }
          }
        />

        {!opened && (
          <Card>
            <CardContent className="flex items-center gap-2 py-10 text-sm text-muted-foreground">
              <Loader2 className="size-4 animate-spin" />
              Checking what is already set up…
            </CardContent>
          </Card>
        )}

        {opened && activeStep === "welcome" && (
          <WelcomeStep onSkip={finishOnboarding} packaged={!!status?.packaged} />
        )}

        {opened && activeStep === "install" && (
          <InstallStep
            status={status}
            loading={statusLoading}
            onRefresh={refreshStatus}
          />
        )}

        {opened && activeStep === "service-account" && <ServiceAccountStep />}

        {opened && activeStep === "tenant" && (
          <TenantStep
            form={tenantForm}
            onChange={setTenantForm}
            onSave={handleAddTenant}
            saving={savingTenant}
            error={tenantError}
            createdTenantId={createdTenantId}
            geminiSaved={geminiSaved}
          />
        )}

        {opened && activeStep === "sso" && (
          <SsoStep config={ssoConfig} onOpen={() => setSsoWizardOpen(true)} />
        )}

        {opened && activeStep === "verify" && (
          <VerifyStep
            status={status}
            loading={statusLoading}
            tenant={verifyTenant}
            checking={verifying}
            onCheck={handleConnectionCheck}
            onAddTenant={() => go("tenant")}
            scopePreflight={scopePreflight}
            onScopeRetry={() => void handleScopeCheck(true)}
          />
        )}

        <div className="flex items-center justify-between pt-2">
          <Button
            variant="ghost"
            size="sm"
            onClick={back}
            disabled={isFirst}
          >
            <ArrowLeft />
            Back
          </Button>
          {isLast ? (
            <Button size="sm" onClick={finishOnboarding} disabled={finishing}>
              {finishing ? <Loader2 className="animate-spin" /> : null}
              Go to dashboard
              <ArrowRight />
            </Button>
          ) : (
            <Button size="sm" onClick={next} disabled={!canContinue}>
              Continue
              <ArrowRight />
            </Button>
          )}
        </div>
      </PageBody>

      <SsoSetupWizard
        open={ssoWizardOpen}
        onOpenChange={setSsoWizardOpen}
        existing={ssoConfig}
        onSaved={setSsoConfig}
      />
    </>
  );
}

function Stepper({
  steps,
  activeStep,
  onSelect,
  completed,
  locked,
}: {
  steps: StepDef[];
  activeStep: StepId;
  onSelect: (id: StepId) => void;
  completed: Record<StepId, boolean>;
  /** Steps that can't be opened yet, with the reason. */
  locked: Partial<Record<StepId, string>>;
}) {
  const activeIdx = steps.findIndex((s) => s.id === activeStep);
  return (
    <nav aria-label="Setup steps" className="rounded-xl border bg-card p-2 sm:p-3">
      <ol className="flex items-center gap-1 sm:gap-2">
        {steps.map((step, idx) => {
          const isActive = step.id === activeStep;
          const isDone = completed[step.id] && !isActive;
          const Icon = step.icon;
          return (
            <li
              key={step.id}
              className={cn(
                "flex min-w-0 items-center gap-1 sm:gap-2",
                idx < steps.length - 1 && "flex-1"
              )}
            >
              <button
                type="button"
                onClick={() => onSelect(step.id)}
                disabled={!!locked[step.id] && !isActive}
                title={locked[step.id]}
                className={cn(
                  "flex shrink-0 items-center gap-2 rounded-lg px-2 py-1.5 outline-none transition-colors focus-visible:ring-3 focus-visible:ring-ring/40 disabled:pointer-events-none disabled:opacity-50",
                  isActive
                    ? "bg-primary/10 text-foreground"
                    : "hover:bg-muted text-muted-foreground"
                )}
              >
                <span
                  className={cn(
                    "h-7 w-7 shrink-0 rounded-full flex items-center justify-center text-xs font-semibold border transition-colors",
                    isActive
                      ? "bg-primary text-primary-foreground border-primary"
                      : isDone
                      ? "border-success bg-success text-primary-foreground"
                      : "bg-background border-border"
                  )}
                >
                  {isDone ? (
                    <Check className="h-3.5 w-3.5" />
                  ) : (
                    <Icon className="h-3.5 w-3.5" />
                  )}
                </span>
                <span className="hidden text-xs font-medium whitespace-nowrap sm:block">
                  {step.short}
                </span>
                <span className="sr-only sm:hidden">{step.short}</span>
              </button>
              {idx < steps.length - 1 && (
                <span
                  className={cn(
                    "h-px min-w-2 flex-1 transition-colors",
                    idx < activeIdx || completed[step.id]
                      ? "bg-success/60"
                      : "bg-border"
                  )}
                />
              )}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}

function WelcomeStep({
  onSkip,
  packaged,
}: {
  onSkip: () => void;
  packaged: boolean;
}) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Welcome to Fondor Open Admin</CardTitle>
        <CardDescription>
          About ten minutes. Open Admin needs{" "}
          {packaged ? "two things" : "three things"} to run admin operations.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-5">
        <div className={cn("grid gap-3", packaged ? "sm:grid-cols-2" : "sm:grid-cols-3")}>
          {!packaged && (
            <PrereqCard
              icon={Terminal}
              title="gws CLI"
              description="Google's official Workspace CLI, installed on this machine."
              tone="blue"
            />
          )}
          <PrereqCard
            icon={Cloud}
            title="Service account"
            description="A Google Cloud service account with domain-wide delegation."
            tone="violet"
          />
          <PrereqCard
            icon={Building2}
            title="Tenant"
            description="A name, a super-admin email, and the path to the account's JSON key."
            tone="emerald"
          />
        </div>

        <p className="text-sm text-muted-foreground">
          Have the{" "}
          <a
            href="https://console.cloud.google.com"
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 underline"
          >
            Google Cloud console <ExternalLink className="size-3" />
          </a>{" "}
          and the{" "}
          <a
            href="https://admin.google.com"
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 underline"
          >
            Admin console <ExternalLink className="size-3" />
          </a>{" "}
          open, signed in as a super admin.
        </p>

        <p className="text-xs text-muted-foreground">
          Already set up, or prefer doing it by hand?{" "}
          <button
            type="button"
            onClick={onSkip}
            className="rounded-sm font-medium underline outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/40"
          >
            Skip the guide
          </button>
          . It stays here, under Setup in the sidebar.
        </p>
      </CardContent>
    </Card>
  );
}

function SsoStep({
  config,
  onOpen,
}: {
  config: PublicSsoConfig | null;
  onOpen: () => void;
}) {
  const preset = config ? SSO_PROVIDER_PRESETS[config.provider] : null;
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <KeyRound className="h-5 w-5" />
          Single sign-on
        </CardTitle>
        <CardDescription>
          Optional. Let admins sign in through your identity provider instead
          of sharing the Open Admin password. You can also do this later, under{" "}
          <strong>Single Sign-On</strong> in the sidebar.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-5">
        <div className="rounded-lg border p-4 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-start gap-3">
            <div
              className={cn(
                "h-9 w-9 rounded-md flex items-center justify-center shrink-0",
                config?.enabled
                  ? "bg-success/10 text-success"
                  : "bg-muted text-muted-foreground"
              )}
            >
              {config?.enabled ? (
                <CheckCircle2 className="h-4 w-4" />
              ) : (
                <KeyRound className="h-4 w-4" />
              )}
            </div>
            <div>
              <p className="text-sm font-medium">
                {config
                  ? `${preset?.label ?? config.provider} — ${
                      config.enabled ? "enabled" : "saved, not enabled yet"
                    }`
                  : "Not configured"}
              </p>
              <p className="text-xs text-muted-foreground mt-0.5">
                {config
                  ? `Login button: "Continue with ${config.displayName}"${
                      config.passwordLoginEnabled
                        ? ", password form kept as a fallback"
                        : ", password sign-in off"
                    }.`
                  : "The login page only offers the password form."}
              </p>
            </div>
          </div>
          <Button size="sm" onClick={onOpen} data-testid="onboarding-sso-open">
            <KeyRound />
            {config ? "Edit single sign-on" : "Set up single sign-on"}
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}

function PrereqCard({
  icon: Icon,
  title,
  description,
  tone,
}: {
  icon: React.ComponentType<{ className?: string }>;
  title: string;
  description: string;
  tone: "blue" | "violet" | "emerald";
}) {
  const toneClass =
    tone === "blue"
      ? "bg-info/10 text-info"
      : tone === "violet"
      ? "bg-primary/10 text-primary"
      : "bg-success/8 text-success";
  return (
    <div className="rounded-lg border p-4">
      <div className={cn("h-9 w-9 rounded-md flex items-center justify-center mb-3", toneClass)}>
        <Icon className="h-5 w-5" />
      </div>
      <p className="text-sm font-semibold">{title}</p>
      <p className="text-xs text-muted-foreground mt-1">{description}</p>
    </div>
  );
}

function InstallStep({
  status,
  loading,
  onRefresh,
}: {
  status: GwsStatus | null;
  loading: boolean;
  onRefresh: () => void;
}) {
  const installed = !!status?.installed;
  const packaged = !!status?.packaged;
  const customBin =
    !!status?.bin && status.bin !== "gws" && status.bin !== "gws.cmd";

  const installCommands = (
    <Tabs defaultValue="mac">
      <TabsList>
        <TabsTrigger value="mac">macOS</TabsTrigger>
        <TabsTrigger value="linux">Linux</TabsTrigger>
        <TabsTrigger value="windows">Windows</TabsTrigger>
      </TabsList>

      <TabsContent value="mac" className="mt-4 space-y-3">
        <CommandSnippet
          label="Install via npm"
          command="npm install -g @googleworkspace/cli"
        />
        <CommandSnippet
          label="Or via Homebrew"
          command="brew install googleworkspace-cli"
        />
      </TabsContent>

      <TabsContent value="linux" className="mt-4 space-y-3">
        <CommandSnippet
          label="Install via npm"
          command="npm install -g @googleworkspace/cli"
        />
        <p className="text-xs text-muted-foreground">
          Needs Node.js 18 or newer on your PATH.
        </p>
      </TabsContent>

      <TabsContent value="windows" className="mt-4 space-y-3">
        <CommandSnippet
          label="Install via npm (PowerShell)"
          command="npm install -g @googleworkspace/cli"
        />
        <p className="text-xs text-muted-foreground">
          If <code className="font-mono">gws --version</code> isn&apos;t
          recognised afterwards, point Open Admin at the shim:
        </p>
        <CommandSnippet
          label="PowerShell: set GWS_BIN"
          command={'$env:GWS_BIN = "C:\\Users\\<you>\\AppData\\Roaming\\npm\\gws.cmd"'}
        />
      </TabsContent>
    </Tabs>
  );

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Terminal />
          {packaged ? "The gws CLI (optional)" : "Install the gws CLI"}
        </CardTitle>
        <CardDescription>
          {packaged
            ? "Nothing to do here. This build runs every Workspace operation through Google's APIs; install the CLI only if you also want it in your terminal."
            : "Pick your platform and run the install command. Open Admin runs this CLI for everything that isn't a direct Google API call."}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-5">
        {packaged ? (
          <MoreInfo label="Install it anyway">{installCommands}</MoreInfo>
        ) : (
          installCommands
        )}

        <div className="rounded-lg border bg-card p-4">
          <div className="flex items-start gap-3">
            <div
              className={cn(
                "flex size-9 shrink-0 items-center justify-center rounded-md",
                installed
                  ? "bg-success/10 text-success"
                  : "bg-muted text-muted-foreground"
              )}
            >
              {loading ? (
                <Loader2 className="size-4 animate-spin" />
              ) : installed ? (
                <CheckCircle2 className="size-4" />
              ) : (
                <XCircle className="size-4" />
              )}
            </div>
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium">CLI status</p>
              {loading ? (
                <p className="mt-0.5 text-xs text-muted-foreground">
                  Checking this machine…
                </p>
              ) : installed ? (
                <p className="mt-0.5 text-xs text-muted-foreground">
                  Found{" "}
                  <span className="font-mono">gws {status?.version ?? ""}</span>
                  {status?.authenticated
                    ? ", signed in."
                    : ". It is not signed in, which only matters for using it in a terminal: Open Admin uses the tenant's service account."}
                </p>
              ) : packaged ? (
                <p className="mt-0.5 text-xs text-muted-foreground">
                  Not installed, and not needed.
                </p>
              ) : (
                <div className="mt-0.5 space-y-1 text-xs text-muted-foreground">
                  <p>
                    Not found yet. Run the command above, then press{" "}
                    <strong>Re-check</strong>.
                  </p>
                  {status?.bin && (
                    <p>
                      Tried to run{" "}
                      <code className="font-mono">{status.bin}</code>
                      {customBin && " (from GWS_BIN)"}.
                    </p>
                  )}
                  {status?.error && (
                    <p className="break-all text-warning-fg">
                      <code className="font-mono">{status.error}</code>
                    </p>
                  )}
                  <p>
                    <code className="font-mono">gws --version</code> has to
                    work in the terminal this app was started from.
                  </p>
                </div>
              )}
            </div>
            <Button
              variant="outline"
              size="sm"
              onClick={onRefresh}
              disabled={loading}
            >
              {loading ? <Loader2 className="animate-spin" /> : null}
              Re-check
            </Button>
          </div>
        </div>

        {(installed || !packaged) && (
          <MoreInfo label="Signing the CLI in, for use in a terminal">
            <p>
              Open Admin does not need this: it works through each
              tenant&apos;s service account. It is for running{" "}
              <code className="font-mono">gws</code> yourself.
            </p>
            <CommandSnippet
              label="Sign in (uses the gcloud CLI)"
              command="gws auth setup"
            />
            <CommandSnippet
              label="Or sign in by hand"
              command="gws auth login -s gmail,calendar"
            />
            <CommandSnippet
              label="Check it works"
              command="gws gmail users getProfile --userId=me"
            />
          </MoreInfo>
        )}

        <p className="text-xs text-muted-foreground">
          <a
            href="https://github.com/googleworkspace/cli"
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 underline"
          >
            googleworkspace/cli on GitHub <ExternalLink className="size-3" />
          </a>
        </p>
      </CardContent>
    </Card>
  );
}

function ServiceAccountStep() {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Cloud className="h-5 w-5" />
          Set up a service account
        </CardTitle>
        <CardDescription>
          A GCP service account with domain-wide delegation lets Open Admin act
          on behalf of any user in your tenant — no per-user OAuth dance.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-6">
        <NumberedStep
          n={1}
          title="Create a service account"
          body={
            <>
              In{" "}
              <a
                href="https://console.cloud.google.com/iam-admin/serviceaccounts"
                target="_blank"
                rel="noopener noreferrer"
                className="underline inline-flex items-center gap-1"
              >
                Google Cloud Console → IAM &amp; Admin → Service Accounts
                <ExternalLink className="h-3 w-3" />
              </a>
              , create a new service account in the GCP project tied to your Workspace.
            </>
          }
        />

        <NumberedStep
          n={2}
          title="Generate a JSON key"
          body={
            <>
              On the service account&apos;s <strong>Keys</strong> tab, add a new
              JSON key. The browser will download a file like{" "}
              <code className="font-mono bg-muted px-1 rounded">
                project-id-abc123.json
              </code>
              . Save it somewhere stable (you&apos;ll paste the full path in the next step).
            </>
          }
        />

        <NumberedStep
          n={3}
          title="Enable the required APIs"
          body={
            <>
              In{" "}
              <a
                href="https://console.cloud.google.com/apis/library"
                target="_blank"
                rel="noopener noreferrer"
                className="underline inline-flex items-center gap-1"
              >
                APIs &amp; Services → Library
                <ExternalLink className="h-3 w-3" />
              </a>
              , enable each of these for the project:
              <ul className="mt-2 grid sm:grid-cols-2 gap-1.5">
                {REQUIRED_APIS.map((api) => (
                  <li
                    key={api.name}
                    className="flex items-center gap-1.5 text-xs text-muted-foreground"
                  >
                    <Check className="h-3 w-3 text-success shrink-0" />
                    {api.name}
                  </li>
                ))}
              </ul>
            </>
          }
        />

        <NumberedStep
          n={4}
          title="Authorise domain-wide delegation"
          body={
            <>
              In{" "}
              <a
                href="https://admin.google.com/ac/owl/domainwidedelegation"
                target="_blank"
                rel="noopener noreferrer"
                className="underline inline-flex items-center gap-1"
              >
                Workspace Admin Console → Security → API Controls → Domain-wide Delegation
                <ExternalLink className="h-3 w-3" />
              </a>
              , add the service account&apos;s <strong>client ID</strong> (from the JSON key) and paste in this comma-separated scope list:
              <div className="relative mt-3">
                <pre className="text-xs font-mono bg-muted rounded-lg p-3 pr-12 overflow-x-auto whitespace-pre">
                  {SCOPE_LIST.join(",\n")}
                </pre>
                <CopyButton
                  value={SCOPE_LIST.join(",")}
                  className="absolute top-2 right-2"
                  label="Copy scopes"
                />
              </div>
            </>
          }
        />

        <Alert variant="warning">
          <AlertCircle className="h-4 w-4 text-warning" />
          <AlertDescription>
            Domain-wide delegation grants the service account broad access. Treat
            the JSON key like a password — store it somewhere only your admin
            machines can read.
          </AlertDescription>
        </Alert>
      </CardContent>
    </Card>
  );
}

function NumberedStep({
  n,
  title,
  body,
}: {
  n: number;
  title: string;
  body: React.ReactNode;
}) {
  return (
    <div className="flex gap-3">
      <div className="h-7 w-7 rounded-full bg-primary text-primary-foreground flex items-center justify-center text-xs font-semibold shrink-0">
        {n}
      </div>
      <div className="flex-1 min-w-0 space-y-1.5">
        <p className="text-sm font-semibold">{title}</p>
        <div className="text-sm text-muted-foreground">{body}</div>
      </div>
    </div>
  );
}

function TenantStep({
  form,
  onChange,
  onSave,
  saving,
  error,
  createdTenantId,
  geminiSaved,
}: {
  form: TenantForm;
  onChange: (f: TenantForm) => void;
  onSave: () => void;
  saving: boolean;
  error: string | null;
  createdTenantId: string | null;
  geminiSaved: boolean;
}) {
  const isCreated = !!createdTenantId;
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Building2 className="h-5 w-5" />
          Add your first tenant
        </CardTitle>
        <CardDescription>
          A tenant ties together a service account JSON, an admin email, and a
          friendly name. Switch between tenants from the sidebar — nothing carries over between them.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-5">
        {error && (
          <Alert variant="destructive">
            <AlertCircle className="h-4 w-4 text-danger" />
            <AlertDescription>
              {error}
            </AlertDescription>
          </Alert>
        )}

        {isCreated && (
          <Alert variant="success">
            <CheckCircle2 className="h-4 w-4 text-success" />
            <AlertDescription>
              Tenant <strong>{form.name}</strong> saved and activated. Continue to verify the connection.
            </AlertDescription>
          </Alert>
        )}

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div className="space-y-1.5">
            <Label htmlFor="ob-name" className="text-xs">
              Display name <span className="text-danger">*</span>
            </Label>
            <Input
              id="ob-name"
              value={form.name}
              onChange={(e) => onChange({ ...form, name: e.target.value })}
              placeholder="Production"
              disabled={isCreated}
            />
            <p className="text-xs text-muted-foreground">
              A short label like <em>Production</em> or <em>Sandbox</em>.
            </p>
          </div>

          <div className="space-y-1.5">
            <Label className="text-xs">Color</Label>
            <div className="flex gap-2 pt-1">
              {TENANT_COLORS.map((color) => {
                const tc = TENANT_COLOR_CLASSES[color];
                const selected = form.color === color;
                return (
                  <button
                    key={color}
                    type="button"
                    onClick={() => onChange({ ...form, color })}
                    title={color}
                    disabled={isCreated}
                    aria-pressed={selected}
                    className={cn(
                      "h-6 w-6 rounded-full transition-transform",
                      tc.dot,
                      selected
                        ? "ring-2 ring-offset-1 ring-foreground scale-110"
                        : "hover:scale-110",
                      isCreated && "opacity-60"
                    )}
                  />
                );
              })}
            </div>
            <p className="text-xs text-muted-foreground">
              Picked up by the sidebar pill so you always see which tenant you&apos;re acting on.
            </p>
          </div>
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="ob-admin" className="text-xs">
            Super-admin email <span className="text-danger">*</span>
          </Label>
          <Input
            id="ob-admin"
            type="email"
            value={form.adminEmail}
            onChange={(e) => onChange({ ...form, adminEmail: e.target.value })}
            placeholder="admin@yourdomain.com"
            disabled={isCreated}
          />
          <p className="text-xs text-muted-foreground">
            The Workspace user the service account will impersonate. Must be a super admin.
          </p>
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="ob-creds" className="text-xs">
            Path to service account JSON <span className="text-danger">*</span>
          </Label>
          <Input
            id="ob-creds"
            value={form.credentialsFile}
            onChange={(e) =>
              onChange({ ...form, credentialsFile: e.target.value })
            }
            placeholder="/Users/me/secrets/sa-key.json"
            className="font-mono"
            disabled={isCreated}
          />
          <p className="text-xs text-muted-foreground">
            Absolute path on this machine. Must end in{" "}
            <code className="font-mono bg-muted px-1 rounded">.json</code>. The file
            stays on disk — only its path is stored in{" "}
            <code className="font-mono bg-muted px-1 rounded">tenants.json</code>.
          </p>
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="ob-gemini" className="text-xs">
            Gemini API key{" "}
            <span className="text-muted-foreground">(optional)</span>
          </Label>
          <Input
            id="ob-gemini"
            // A secret: masked on screen, kept out of the browser's form
            // history, and blanked from the page once saved.
            type="password"
            autoComplete="off"
            spellCheck={false}
            value={form.geminiApiKey}
            onChange={(e) =>
              onChange({ ...form, geminiApiKey: e.target.value })
            }
            placeholder={
              isCreated
                ? geminiSaved
                  ? "Saved with the tenant"
                  : "None saved"
                : "AIza... — only needed for AI Command and User Audit"
            }
            disabled={isCreated}
          />
          <p className="text-xs text-muted-foreground">
            Leave blank to fall back to the{" "}
            <code className="font-mono bg-muted px-1 rounded">
              GOOGLE_GENERATIVE_AI_API_KEY
            </code>{" "}
            env var. Get one free at{" "}
            <a
              href="https://aistudio.google.com/apikey"
              target="_blank"
              rel="noopener noreferrer"
              className="underline inline-flex items-center gap-1"
            >
              Google AI Studio <ExternalLink className="h-3 w-3" />
            </a>
            .
          </p>
        </div>

        <div className="flex justify-end pt-1">
          {isCreated ? (
            <Badge
              variant="outline"
              className="border-success/25 bg-success/10 text-success-fg"
            >
              <CheckCircle2 className="h-3.5 w-3.5 mr-1" />
              Tenant saved
            </Badge>
          ) : (
            <Button onClick={onSave} disabled={saving}>
              {saving ? (
                <Loader2 className="h-4 w-4 mr-1.5 animate-spin" />
              ) : (
                <Check className="h-4 w-4 mr-1.5" />
              )}
              {saving ? "Saving..." : "Save tenant"}
            </Button>
          )}
        </div>
      </CardContent>
    </Card>
  );
}

function VerifyStep({
  status,
  loading,
  tenant,
  checking,
  onCheck,
  onAddTenant,
  scopePreflight,
  onScopeRetry,
}: {
  status: GwsStatus | null;
  loading: boolean;
  /** The tenant to check: the one added in this wizard, else the active one. */
  tenant: { id: string; name: string } | null;
  checking: boolean;
  onCheck: () => void;
  onAddTenant: () => void;
  scopePreflight: PreflightState | null;
  onScopeRetry: () => void;
}) {
  const packaged = !!status?.packaged;
  const missing =
    scopePreflight?.kind === "ok"
      ? scopePreflight.data.results.filter((r) => !r.authorized).length
      : 0;
  const connection =
    scopePreflight?.kind === "ok"
      ? missing === 0
        ? { ok: true, detail: "All scopes authorized" }
        : { ok: false, detail: `${missing} scope${missing === 1 ? "" : "s"} missing` }
      : scopePreflight?.kind === "error"
        ? { ok: false, detail: "Check failed" }
        : null;
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <PartyPopper className="h-5 w-5" />
          Verify and finish
        </CardTitle>
        <CardDescription>
          {tenant ? (
            <>
              One last sanity check that Open Admin can talk to{" "}
              <strong>{tenant.name}</strong> with the service account you
              configured.
            </>
          ) : (
            <>There is no tenant to check yet.</>
          )}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-5">
        {!tenant && !loading && (
          <Alert variant="warning">
            <AlertCircle className="h-4 w-4 text-warning" />
            <AlertDescription>
              Add a tenant first — Open Admin has nothing to connect to yet.{" "}
              <button
                type="button"
                className="underline font-medium"
                onClick={onAddTenant}
              >
                Go to the tenant step
              </button>
            </AlertDescription>
          </Alert>
        )}

        <div className="rounded-lg border p-4 space-y-3">
          <StatusRow
            label={packaged ? "gws CLI (optional)" : "gws CLI installed"}
            ok={!!status?.installed}
            optional={packaged}
            loading={loading}
            detail={
              status?.installed
                ? `v${status?.version}`
                : packaged
                ? "Not needed"
                : "Not detected"
            }
          />
          {status?.installed && (
            <StatusRow
              label="gws CLI signed in (terminal use only)"
              ok={!!status.authenticated}
              optional
              loading={loading}
              detail={status.authenticated ? "Signed in" : "Not signed in"}
            />
          )}
          <StatusRow
            label="Tenant configured"
            ok={!!tenant}
            loading={loading}
            detail={tenant ? tenant.name : "None yet"}
          />
          <StatusRow
            label="Connection to the tenant"
            ok={!!connection?.ok}
            optional={!connection}
            loading={scopePreflight?.kind === "loading"}
            detail={connection ? connection.detail : "Not checked yet"}
          />
        </div>

        {tenant && (
          <div className="rounded-lg border p-4 space-y-3">
            <div>
              <p className="text-sm font-medium">Run the connection check</p>
              <p className="text-xs text-muted-foreground mt-0.5">
                Asks Google for a token for every permission Open Admin uses,
                as {tenant.name}&apos;s admin. A missing one shows up here
                instead of breaking an operation later.
              </p>
            </div>
            <div className="flex items-center gap-3">
              <Button
                variant="outline"
                size="sm"
                onClick={onCheck}
                disabled={checking || scopePreflight?.kind === "loading"}
              >
                {checking ? <Loader2 className="animate-spin" /> : null}
                {checking ? "Running check…" : "Run connection check"}
              </Button>
              {connection?.ok && (
                <span className="text-sm text-success inline-flex items-center gap-1.5">
                  <CheckCircle2 className="h-4 w-4" />
                  Open Admin can reach {tenant.name}
                </span>
              )}
              {connection && !connection.ok && (
                <span className="text-sm text-danger inline-flex items-center gap-1.5">
                  <XCircle className="h-4 w-4" />
                  {connection.detail}
                </span>
              )}
            </div>
            {scopePreflight && (
              <ScopePreflightPanel state={scopePreflight} onRetry={onScopeRetry} />
            )}
          </div>
        )}

        <div className="rounded-lg border p-4 space-y-2">
          <p className="text-sm font-medium flex items-center gap-2">
            <Download className="h-4 w-4" />
            Save a configuration backup
          </p>
          <p className="text-xs text-muted-foreground">
            Export this setup from <strong>App Settings</strong> to keep a
            copy or move it to another server. The full export contains the
            service-account keys, so store it like a password.
          </p>
          <div className="flex flex-wrap items-center gap-2 pt-1">
            <Link
              href="/settings"
              className={cn(buttonVariants({ variant: "outline", size: "sm" }))}
            >
              <Download />
              Open configuration backup
            </Link>
            <a
              href="/api/config/export"
              download
              className={cn(buttonVariants({ variant: "ghost", size: "sm" }))}
            >
              Download without keys or secrets
            </a>
          </div>
        </div>
      </CardContent>
    </Card>
  );
}

function StatusRow({
  label,
  ok,
  loading,
  detail,
  optional = false,
}: {
  label: string;
  ok: boolean;
  loading: boolean;
  detail: string;
  /** Render a not-ok row as a neutral fact rather than a failure. */
  optional?: boolean;
}) {
  return (
    <div className="flex items-center justify-between">
      <div className="flex items-center gap-2.5">
        {loading ? (
          <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
        ) : ok ? (
          <CheckCircle2 className="h-4 w-4 text-success" />
        ) : (
          <XCircle
            className={`h-4 w-4 ${
              optional ? "text-muted-foreground" : "text-danger"
            }`}
          />
        )}
        <span className="text-sm">{label}</span>
      </div>
      <span className="text-xs text-muted-foreground font-mono">{detail}</span>
    </div>
  );
}

function CommandSnippet({
  label,
  command,
}: {
  label: string;
  command: string;
}) {
  return (
    <div className="space-y-1">
      <p className="text-[11px] uppercase tracking-wider font-semibold text-muted-foreground">
        {label}
      </p>
      <div className="relative">
        <pre className="text-xs sm:text-sm font-mono bg-muted rounded-lg p-3 pr-20 overflow-x-auto">
          {command}
        </pre>
        <CopyButton value={command} className="absolute top-1.5 right-1.5" />
      </div>
    </div>
  );
}
