"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Button, buttonVariants } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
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
  Download,
  ExternalLink,
  FileKey2,
  KeyRound,
  Loader2,
  PartyPopper,
  Rocket,
  ShieldCheck,
  Waypoints,
} from "lucide-react";
import { SsoSetupWizard } from "@/components/sso-setup-wizard";
import { MAY_BE_DONE } from "@/lib/job-request";
import { loadSsoConfig } from "@/lib/sso-client";
import { SSO_PROVIDER_PRESETS, type PublicSsoConfig } from "@/lib/sso-types";
import { cn } from "@/lib/utils";
import {
  TENANT_COLORS,
  TENANT_COLOR_CLASSES,
  type TenantColor,
} from "@/lib/tenants";
import { notifyTenantsChanged, switchTenantInTurn } from "@/lib/tenant-client";
import type { Tenant } from "@/lib/tenant-types";
import { ScopePreflightPanel, type PreflightState } from "@/components/scope-preflight-panel";
import { connectionIsHealthy } from "@/lib/connection-diagnosis";
import {
  KeyFileField,
  KeySummary,
  keyFactsOf,
  keyRequestFields,
  type KeyChoice,
} from "@/components/key-file-field";
import { checkedAgo, runConnectionCheck, useConnection } from "@/lib/connection-client";
import {
  apiLibraryLink,
  delegationLink,
  enableApisLink,
  serviceAccountsLink,
} from "@/lib/google-links";
import {
  apisForSet,
  PERMISSION_SETS,
  scopesForSet,
  type PermissionSet,
} from "@/lib/required-scopes";
import type { KeyFacts } from "@/lib/service-account-key";

/**
 * The setup guide: from nothing to a tenant that is known to work.
 *
 * The order follows what each step needs from the one before. The key comes
 * first because it names the service account's client ID and its project, and
 * with those the two Google steps can be links that arrive filled in, where
 * they used to be a list of things to copy between tabs. Saving the tenant
 * runs the connection check straight away, so a mistyped address or a
 * missing approval is found on the screen where it can be fixed.
 */

type StepId = "welcome" | "key" | "google" | "tenant" | "finish";

interface StepDef {
  id: StepId;
  short: string;
  icon: React.ComponentType<{ className?: string }>;
}

const STEPS: StepDef[] = [
  { id: "welcome", short: "Start", icon: Rocket },
  { id: "key", short: "Key", icon: FileKey2 },
  { id: "google", short: "Google", icon: Waypoints },
  { id: "tenant", short: "Connect", icon: Building2 },
  { id: "finish", short: "Finish", icon: PartyPopper },
];

interface TenantForm {
  name: string;
  color: TenantColor;
  adminEmail: string;
  geminiApiKey: string;
}

const defaultTenantForm = (): TenantForm => ({
  name: "Production",
  color: "blue",
  adminEmail: "",
  geminiApiKey: "",
});

export default function SetupPage() {
  const router = useRouter();
  const [activeStep, setActiveStep] = useState<StepId>("welcome");
  // Which step to open on is not known until the tenant list answers: someone
  // with a tenant already is here to check on things, not to be welcomed.
  const [opened, setOpened] = useState(false);
  const openedRef = useRef(false);
  // Someone who picked a step before that answer came is where they want to be.
  const pickedStep = useRef(false);
  const [keyChoice, setKeyChoice] = useState<KeyChoice>({ kind: "none" });
  const [permissionSet, setPermissionSet] = useState<PermissionSet>("full");
  const [tenantForm, setTenantForm] = useState<TenantForm>(defaultTenantForm());
  // The tenant this visit made, once it has been saved.
  const [created, setCreated] = useState<{ id: string; name: string } | null>(null);
  // A Gemini key went in with the tenant; the field itself is blanked once
  // saved, so this is what says so.
  const [geminiSaved, setGeminiSaved] = useState(false);
  const [savingTenant, setSavingTenant] = useState(false);
  const [tenantError, setTenantError] = useState<string | null>(null);
  const [tenantCount, setTenantCount] = useState<number>(0);
  // The server's active tenant, for an operator re-visiting the guide with
  // tenants already configured: the last step checks that one.
  const [activeTenant, setActiveTenant] = useState<{ id: string; name: string } | null>(null);
  // The last connection check run here, with the tenant it was about. The
  // Connect step is about the tenant being added and the last step can be
  // about another one, and neither may show the other's result: next to it is
  // a button that changes the tenant.
  const [check, setCheck] = useState<{ tenantId: string; state: PreflightState } | null>(null);
  const [ssoConfig, setSsoConfig] = useState<PublicSsoConfig | null>(null);
  const [ssoWizardOpen, setSsoWizardOpen] = useState(false);
  const [finishing, setFinishing] = useState(false);
  const connection = useConnection();

  const refreshTenants = useCallback(async () => {
    const t = await fetch("/api/tenants")
      .then((r) => r.json())
      .then((d) => {
        const tenants: Array<{ id?: unknown; name?: unknown }> = Array.isArray(d?.tenants)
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
      .catch(() => ({ count: 0, active: null }));
    setTenantCount(t.count);
    setActiveTenant(t.active);
    if (!openedRef.current) {
      openedRef.current = true;
      if (t.count > 0 && !pickedStep.current) setActiveStep("finish");
      setOpened(true);
    }
  }, []);

  useEffect(() => {
    void refreshTenants();
    // Seed the single sign-on card for operators re-visiting the guide.
    let cancelled = false;
    loadSsoConfig()
      .then((d) => {
        if (!cancelled) setSsoConfig(d.config);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [refreshTenants]);

  /**
   * Leaving the guide through any "done" affordance records completion, so
   * the first-launch prompt stops offering itself. Best-effort: a failed
   * write just means the guide is offered again next launch.
   */
  const finishOnboarding = useCallback(
    async (to: string = "/") => {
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
        router.push(to);
      }
    },
    [router]
  );

  const stepIndex = STEPS.findIndex((s) => s.id === activeStep);
  const isFirst = stepIndex === 0;
  const isLast = stepIndex === STEPS.length - 1;

  function go(id: StepId) {
    pickedStep.current = true;
    setActiveStep(id);
    if (typeof window !== "undefined") {
      window.scrollTo({ top: 0, behavior: "smooth" });
    }
  }

  const keyFacts = keyFactsOf(keyChoice);
  // A tenant exists, made here or before: the last step needs one.
  const hasTenant = !!created || tenantCount > 0;
  // Back on this page with a Workspace already connected, and not part-way
  // through adding another: the earlier steps were done, so they show as done.
  const settled = !created && !keyFacts && tenantCount > 0;
  // The tenant the last step is about: the one just added, else the active one.
  const finishTenant = created ?? activeTenant;
  const checkOf = (tenant: { id: string } | null): PreflightState | null =>
    tenant && check?.tenantId === tenant.id ? check.state : null;
  const finishCheck = checkOf(finishTenant);
  const connectionOk = finishCheck?.kind === "ok" && connectionIsHealthy(finishCheck.data);

  // Step-level "can the user move on?" gate.
  const canContinue =
    activeStep === "key"
      ? // Someone re-visiting with a tenant may look around without a key.
        !!keyFacts || hasTenant
      : activeStep === "tenant"
        ? hasTenant
        : true;

  async function runCheck(tenantId: string) {
    setCheck({ tenantId, state: { kind: "loading" } });
    const outcome = await runConnectionCheck(tenantId);
    // Started again since: that check's answer is the one to show.
    if (!outcome) return;
    const state: PreflightState = outcome.ok
      ? { kind: "ok", data: outcome.result }
      : { kind: "error", message: outcome.error };
    // Not over the check of another tenant that was started meanwhile.
    setCheck((shown) => (shown?.tenantId === tenantId ? { tenantId, state } : shown));
  }

  /** Begin with another tenant, with nothing left over from the last one. */
  function startAnother() {
    setKeyChoice({ kind: "none" });
    setPermissionSet("full");
    setTenantForm(defaultTenantForm());
    setTenantError(null);
    setGeminiSaved(false);
    go("key");
  }

  /** Create the tenant, or save changes to the one this visit made; then check it. */
  async function handleSaveTenant() {
    setTenantError(null);
    if (!tenantForm.name.trim()) return setTenantError("Give the tenant a name.");
    if (!tenantForm.adminEmail.trim()) {
      return setTenantError("Enter the address of a super admin in your Workspace.");
    }
    if (!created && !keyFacts) {
      return setTenantError("Choose the service account key first, on the Key step.");
    }

    setSavingTenant(true);
    try {
      // The key travels with the request only while the browser still holds
      // it: on the first save, or when another was chosen since.
      const sendsKey = !created || keyChoice.kind === "upload";
      const res = await fetch(created ? `/api/tenants/${created.id}` : "/api/tenants", {
        method: created ? "PUT" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: tenantForm.name.trim(),
          color: tenantForm.color,
          adminEmail: tenantForm.adminEmail.trim(),
          permissionSet,
          ...(tenantForm.geminiApiKey.trim()
            ? { geminiApiKey: tenantForm.geminiApiKey.trim() }
            : {}),
          ...(sendsKey ? keyRequestFields(keyChoice) : {}),
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setTenantError(data?.error ?? "The tenant could not be saved.");
        return;
      }
      const id: string | undefined = data?.tenant?.id;
      if (!id) {
        setTenantError("The server saved the tenant but did not say which one it is.");
        return;
      }
      const name =
        typeof data?.tenant?.name === "string" ? data.tenant.name : tenantForm.name.trim();
      if (!created) {
        // The first tenant is activated by the server on add. Activate
        // explicitly anyway, and move this tab to it, so the check and what
        // follows use this one. As every switch of this tab is made, in its
        // turn: asked for by itself while one from the sidebar was under
        // way, it left the server on this tenant and the tab on that one.
        // The sidebar says so when it does not go through.
        await switchTenantInTurn(id, data.tenant as Tenant);
      }
      setCreated({ id, name });
      // Saved with the tenant: neither secret stays in page state. The key
      // becomes "the file the server now has".
      if (tenantForm.geminiApiKey.trim()) setGeminiSaved(true);
      setTenantForm((f) => ({ ...f, geminiApiKey: "" }));
      const facts: KeyFacts | null = (data?.key as KeyFacts | undefined) ?? keyFacts;
      if (typeof data?.tenant?.credentialsFile === "string") {
        setKeyChoice({ kind: "path", path: data.tenant.credentialsFile, facts });
      }
      // Tell the persistent sidebar switcher to refetch so it shows the new
      // tenant instead of the "Add a tenant" placeholder until a full reload.
      notifyTenantsChanged();
      void refreshTenants();
      await runCheck(id);
    } catch {
      setTenantError(MAY_BE_DONE);
    } finally {
      setSavingTenant(false);
    }
  }

  /**
   * Google has authorised the other list: make the tenant match, check again.
   * `target` is the tenant the result shown is about, named by whoever shows
   * it and never worked out here.
   */
  async function switchSet(target: { id: string }, set: PermissionSet) {
    // The guide's own choice of permissions follows only the tenant it made.
    if (target.id === created?.id) setPermissionSet(set);
    const failed = (message: string) =>
      setCheck({ tenantId: target.id, state: { kind: "error", message } });
    try {
      const res = await fetch(`/api/tenants/${target.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ permissionSet: set }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => null);
        failed(data?.error ?? "The tenant could not be changed.");
        return;
      }
      notifyTenantsChanged();
      await runCheck(target.id);
    } catch {
      failed("Could not reach the server.");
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
            key: !!keyFacts || !!created || settled,
            google: !!created || settled,
            tenant: !!created || settled,
            finish: connectionOk,
          }}
          locked={{
            ...(keyFacts || hasTenant
              ? {}
              : { google: "Choose the key first", tenant: "Choose the key first" }),
            ...(hasTenant ? {} : { finish: "Connect a tenant first" }),
          }}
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
          <WelcomeStep onSkip={() => void finishOnboarding()} tenantCount={tenantCount} />
        )}

        {opened && activeStep === "key" && (
          <KeyStep
            value={keyChoice}
            onChange={setKeyChoice}
            // Once saved, the key is the tenant's; changing it is a new upload.
            saved={!!created}
            tenantCount={created ? 0 : tenantCount}
          />
        )}

        {opened && activeStep === "google" && (
          <GoogleStep facts={keyFacts} set={permissionSet} onSetChange={setPermissionSet} />
        )}

        {opened && activeStep === "tenant" && (
          <TenantStep
            form={tenantForm}
            onChange={setTenantForm}
            onSave={() => void handleSaveTenant()}
            saving={savingTenant}
            error={tenantError}
            created={created}
            geminiSaved={geminiSaved}
            facts={keyFacts}
            set={permissionSet}
            check={checkOf(created)}
            onRecheck={() => created && void runCheck(created.id)}
            onSwitchSet={(s) => created && void switchSet(created, s)}
            onChooseKey={() => go("key")}
          />
        )}

        {opened && activeStep === "finish" && (
          <FinishStep
            tenant={finishTenant}
            check={finishCheck}
            stored={
              connection.status === "loaded" && connection.tenantId === finishTenant?.id
                ? connection.health
                : null
            }
            onCheck={() => finishTenant && void runCheck(finishTenant.id)}
            onSwitchSet={(s) => finishTenant && void switchSet(finishTenant, s)}
            // Once this visit has made a tenant the guide is about that one;
            // the Tenants page adds further ones.
            onAddTenant={created ? null : startAnother}
            onFinish={(to) => void finishOnboarding(to)}
            finishing={finishing}
            ssoConfig={ssoConfig}
            onOpenSso={() => setSsoWizardOpen(true)}
          />
        )}

        <div className="flex items-center justify-between pt-2">
          <Button
            variant="ghost"
            size="sm"
            onClick={() => !isFirst && go(STEPS[stepIndex - 1].id)}
            disabled={isFirst}
          >
            <ArrowLeft />
            Back
          </Button>
          {isLast ? (
            <Button
              size="sm"
              variant="outline"
              onClick={() => void finishOnboarding()}
              disabled={finishing}
              data-testid="setup-dashboard"
            >
              {finishing ? <Loader2 className="animate-spin" /> : null}
              Go to dashboard
              <ArrowRight />
            </Button>
          ) : (
            <Button
              size="sm"
              onClick={() => go(STEPS[stepIndex + 1].id)}
              disabled={!canContinue}
              data-testid="setup-continue"
            >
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
                data-testid={`setup-step-${step.id}`}
                aria-current={isActive ? "step" : undefined}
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

function WelcomeStep({ onSkip, tenantCount }: { onSkip: () => void; tenantCount: number }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Welcome to Fondor Open Admin</CardTitle>
        <CardDescription>
          About ten minutes, three steps. Nothing to install: everything
          happens here and in two Google consoles.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-5">
        <div className="grid gap-3 sm:grid-cols-3">
          <PrereqCard
            icon={FileKey2}
            title="1. A key"
            description="Create a service account in Google Cloud and hand its key file to Open Admin."
            tone="blue"
          />
          <PrereqCard
            icon={Waypoints}
            title="2. Two approvals"
            description="Switch on the APIs and authorise the service account, from links that arrive filled in."
            tone="violet"
          />
          <PrereqCard
            icon={Building2}
            title="3. Your admin address"
            description="Open Admin checks the connection as soon as you save it."
            tone="emerald"
          />
        </div>

        <p className="text-sm text-muted-foreground">
          You need to be a <strong>super admin</strong> of the Workspace, and
          able to create a service account in a{" "}
          <a
            href="https://console.cloud.google.com"
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 underline"
          >
            Google Cloud project <ExternalLink className="size-3" />
          </a>
          . A new, empty project is fine and costs nothing.
        </p>

        <p className="text-xs text-muted-foreground">
          {tenantCount > 0
            ? "Already set up? "
            : "Already have a configuration backup, or prefer doing it by hand? "}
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

function KeyStep({
  value,
  onChange,
  saved,
  tenantCount,
}: {
  value: KeyChoice;
  onChange: (next: KeyChoice) => void;
  saved: boolean;
  tenantCount: number;
}) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <FileKey2 className="h-5 w-5" />
          Create a service account key
        </CardTitle>
        <CardDescription>
          A service account is how Open Admin signs in to Google. Its key is a
          small file you create once and hand over here.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-6">
        {tenantCount > 0 && (
          <Alert variant="info">
            <AlertCircle className="h-4 w-4" />
            <AlertDescription>
              {tenantCount === 1 ? "A tenant is" : `${tenantCount} tenants are`}{" "}
              already connected. These steps add another one.
            </AlertDescription>
          </Alert>
        )}

        <NumberedStep
          n={1}
          title="Create a service account"
          body={
            <>
              Open{" "}
              <a
                href={serviceAccountsLink()}
                target="_blank"
                rel="noopener noreferrer"
                className="underline inline-flex items-center gap-1"
              >
                Service accounts in the Google Cloud console
                <ExternalLink className="h-3 w-3" />
              </a>
              , pick a project and choose <strong>Create service account</strong>.
              Any name will do. It needs no roles: skip the two optional
              &quot;grant access&quot; steps.
            </>
          }
        />

        <NumberedStep
          n={2}
          title="Download a JSON key"
          body={
            <>
              Open the new service account, go to its <strong>Keys</strong>{" "}
              tab, choose <strong>Add key</strong>, then{" "}
              <strong>Create new key</strong>, and keep the type as{" "}
              <strong>JSON</strong>. Your browser downloads a file with a name
              like{" "}
              <code className="font-mono bg-muted px-1 rounded">
                my-project-1a2b3c4d5e6f.json
              </code>
              .
              <MoreInfo label="Google says key creation is disabled?" className="mt-2">
                <p>
                  Newer Google Cloud organisations block service account keys
                  with the organisation policy{" "}
                  <em>Disable service account key creation</em>. Someone with
                  the Organisation Policy Administrator role has to turn that
                  policy off for this project (IAM &amp; Admin, then
                  Organisation policies) before a key can be made.
                </p>
              </MoreInfo>
            </>
          }
        />

        <NumberedStep
          n={3}
          title="Give the key to Open Admin"
          body={
            <div className="space-y-2 text-foreground">
              <KeyFileField value={value} onChange={onChange} disabled={saved} />
              {saved && (
                <p className="text-xs text-muted-foreground">
                  This key is saved with the tenant. To use another, replace it
                  on the Tenants page.
                </p>
              )}
            </div>
          }
        />

        <Alert variant="warning">
          <AlertCircle className="h-4 w-4 text-warning" />
          <AlertDescription>
            Treat the key file like a password: once the next step is done,
            whoever holds it can act across your Workspace. After you have
            handed it over here, delete the copy in your downloads folder.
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

function GoogleStep({
  facts,
  set,
  onSetChange,
}: {
  facts: KeyFacts | null;
  set: PermissionSet;
  onSetChange: (set: PermissionSet) => void;
}) {
  const scopes = scopesForSet(set);
  const scopeList = scopes.map((s) => s.scope);
  const apis = apisForSet(set);
  const readOnly = scopes.filter((s) => s.readOnly).length;
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Waypoints className="h-5 w-5" />
          Two approvals in Google
        </CardTitle>
        <CardDescription>
          {facts ? (
            <>
              Both links below open with{" "}
              <span className="font-medium text-foreground break-all">{facts.clientEmail}</span>
              &apos;s details already entered.
            </>
          ) : (
            <>Switch on the APIs, then authorise the service account for your domain.</>
          )}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-6">
        <div className="space-y-2">
          <p className="text-sm font-semibold">How much should Open Admin be allowed to do?</p>
          <div
            role="radiogroup"
            aria-label="Permission set"
            className="grid gap-2 sm:grid-cols-2"
          >
            {PERMISSION_SETS.map((option) => {
              const selected = option.id === set;
              const count = scopesForSet(option.id).length;
              return (
                <button
                  key={option.id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  data-testid={`permission-set-${option.id}`}
                  onClick={() => onSetChange(option.id)}
                  className={cn(
                    "flex flex-col justify-start rounded-lg border p-3 text-left outline-none transition-colors focus-visible:ring-3 focus-visible:ring-ring/40",
                    selected
                      ? "border-primary bg-primary/5"
                      : "border-border hover:border-foreground/20"
                  )}
                >
                  <span className="flex items-center justify-between gap-2">
                    <span className="text-sm font-semibold">{option.name}</span>
                    <span className="text-xs text-muted-foreground">
                      {count} permissions
                    </span>
                  </span>
                  <span className="mt-1 block text-xs text-muted-foreground">
                    {option.summary}
                  </span>
                </button>
              );
            })}
          </div>
          <MoreInfo
            label={`The ${scopes.length} permissions in this set${
              set === "audit" ? `, ${readOnly} of them read-only` : ""
            }`}
          >
            <ul className="space-y-1.5">
              {scopes.map((s) => (
                <li key={s.scope}>
                  <span className="font-medium text-foreground">{s.label}</span>
                  {s.readOnly && (
                    <Badge variant="outline" className="ml-1.5 px-1.5 py-0 text-[10px]">
                      read-only
                    </Badge>
                  )}
                  <span className="block">{s.feature}</span>
                </li>
              ))}
            </ul>
            {set === "audit" && (
              <p>
                Google has no read-only form of the other two, so each allows
                a little more than reading: revoking an app&apos;s access or
                signing a user out, and changing mail settings such as
                filters and signatures. Open Admin does those only when you
                ask, after a confirmation. You can move to the full set later
                from the Tenants page.
              </p>
            )}
          </MoreInfo>
        </div>

        <NumberedStep
          n={1}
          title={`Switch on ${apis.length} APIs in the key's project`}
          body={
            <div className="space-y-2">
              <a
                href={enableApisLink(
                  apis.map((a) => a.id),
                  facts?.projectId
                )}
                target="_blank"
                rel="noopener noreferrer"
                data-testid="enable-apis-link"
                className={cn(buttonVariants({ variant: "outline", size: "sm" }), "text-foreground")}
              >
                Enable all {apis.length} in the Cloud console
                <ExternalLink />
              </a>
              <p>
                {facts?.projectId ? (
                  <>
                    Check the page says project{" "}
                    <code className="font-mono bg-muted px-1 rounded">{facts.projectId}</code>,
                    then confirm.
                  </>
                ) : (
                  <>Pick the project the service account is in, then confirm.</>
                )}
              </p>
              <MoreInfo label="Or enable them one at a time">
                <ul className="space-y-1">
                  {apis.map((api) => (
                    <li key={api.id}>
                      <a
                        href={apiLibraryLink(api.id, facts?.projectId)}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 font-medium text-foreground underline"
                      >
                        {api.name}
                        <ExternalLink className="size-3" />
                      </a>
                      <span className="block">{api.feature}</span>
                    </li>
                  ))}
                </ul>
              </MoreInfo>
            </div>
          }
        />

        <NumberedStep
          n={2}
          title="Authorise the service account for your domain"
          body={
            <div className="space-y-2">
              <a
                href={delegationLink(facts?.clientId, scopeList)}
                target="_blank"
                rel="noopener noreferrer"
                data-testid="delegation-link"
                className={cn(buttonVariants({ variant: "outline", size: "sm" }), "text-foreground")}
              >
                {facts?.clientId
                  ? "Open the Admin console, filled in"
                  : "Open domain-wide delegation in the Admin console"}
                <ExternalLink />
              </a>
              <p>
                {facts?.clientId ? (
                  <>
                    Signed in as a super admin, you land on the &quot;add a
                    client&quot; form with the client ID and all{" "}
                    {scopeList.length} scopes entered. Press{" "}
                    <strong>Authorise</strong>.
                  </>
                ) : (
                  <>
                    Choose <strong>Add new</strong>, enter the service
                    account&apos;s client ID (the <code className="font-mono">client_id</code>{" "}
                    in its key file) and paste the scope list.
                  </>
                )}
              </p>
              <div className="flex flex-wrap items-center gap-2 text-xs">
                {facts?.clientId && (
                  <span className="inline-flex items-center gap-1.5 rounded-md border bg-card py-1 pr-1 pl-2 text-foreground">
                    Client ID <code className="font-mono">{facts.clientId}</code>
                    <CopyButton value={facts.clientId} label="Copy client ID" />
                  </span>
                )}
                <span className="inline-flex items-center gap-1.5 rounded-md border bg-card py-1 pr-1 pl-2 text-foreground">
                  {scopeList.length} scopes, comma-separated
                  <CopyButton value={scopeList.join(",")} label="Copy scopes" />
                </span>
              </div>
              <p className="text-xs">
                The buttons above are for pasting by hand if the form opens
                empty. The next step checks that Google accepted every one.
              </p>
            </div>
          }
        />
      </CardContent>
    </Card>
  );
}

function TenantStep({
  form,
  onChange,
  onSave,
  saving,
  error,
  created,
  geminiSaved,
  facts,
  set,
  check,
  onRecheck,
  onSwitchSet,
  onChooseKey,
}: {
  form: TenantForm;
  onChange: (f: TenantForm) => void;
  onSave: () => void;
  saving: boolean;
  error: string | null;
  created: { id: string; name: string } | null;
  geminiSaved: boolean;
  facts: KeyFacts | null;
  set: PermissionSet;
  check: PreflightState | null;
  onRecheck: () => void;
  onSwitchSet: (set: PermissionSet) => void;
  onChooseKey: () => void;
}) {
  const setInfo = PERMISSION_SETS.find((s) => s.id === set);
  const checking = saving || check?.kind === "loading";
  const works = check?.kind === "ok" && connectionIsHealthy(check.data);
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Building2 className="h-5 w-5" />
          Connect your Workspace
        </CardTitle>
        <CardDescription>
          A tenant is one Google Workspace: its key, the admin Open Admin acts
          as, and a name to tell it apart in the sidebar. Saving checks the
          connection with Google straight away.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-5">
        {!created && !facts && (
          <Alert variant="warning">
            <AlertCircle className="h-4 w-4 text-warning" />
            <AlertDescription>
              There is no key yet.{" "}
              <button type="button" className="underline font-medium" onClick={onChooseKey}>
                Go to the Key step
              </button>
            </AlertDescription>
          </Alert>
        )}

        {facts && (
          <div className="space-y-1.5">
            <KeySummary
              facts={facts}
              source={`${setInfo?.name ?? set} permissions`}
            />
          </div>
        )}

        <div className="space-y-1.5">
          <Label htmlFor="ob-admin" className="text-xs">
            Super admin email <span className="text-danger">*</span>
          </Label>
          <Input
            id="ob-admin"
            type="email"
            value={form.adminEmail}
            onChange={(e) => onChange({ ...form, adminEmail: e.target.value })}
            placeholder="admin@yourdomain.com"
            autoComplete="off"
            spellCheck={false}
          />
          <p className="text-xs text-muted-foreground">
            A super admin of the Workspace, usually you. Open Admin acts as
            this account when it talks to Google.
          </p>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div className="space-y-1.5">
            <Label htmlFor="ob-name" className="text-xs">
              Name <span className="text-danger">*</span>
            </Label>
            <Input
              id="ob-name"
              value={form.name}
              onChange={(e) => onChange({ ...form, name: e.target.value })}
              placeholder="Production"
            />
            <p className="text-xs text-muted-foreground">
              A short label like <em>Production</em> or <em>Sandbox</em>.
            </p>
          </div>

          <div className="space-y-1.5">
            <Label id="ob-colour" className="text-xs">
              Colour
            </Label>
            <div role="group" aria-labelledby="ob-colour" className="flex gap-2 pt-1">
              {TENANT_COLORS.map((color) => {
                const tc = TENANT_COLOR_CLASSES[color];
                const selected = form.color === color;
                return (
                  <button
                    key={color}
                    type="button"
                    onClick={() => onChange({ ...form, color })}
                    title={color}
                    aria-label={color}
                    aria-pressed={selected}
                    className={cn(
                      "h-6 w-6 rounded-full transition-transform outline-none focus-visible:ring-3 focus-visible:ring-ring/40",
                      tc.dot,
                      selected
                        ? "ring-2 ring-offset-1 ring-foreground scale-110"
                        : "hover:scale-110"
                    )}
                  />
                );
              })}
            </div>
            <p className="text-xs text-muted-foreground">
              Shown in the sidebar, so you always see which tenant you are on.
            </p>
          </div>
        </div>

        <MoreInfo
          label={
            geminiSaved
              ? "AI features: a Gemini key is saved"
              : "AI features (optional): add a Gemini API key"
          }
        >
          <div className="space-y-1.5">
            <Label htmlFor="ob-gemini" className="text-xs text-foreground">
              Gemini API key
            </Label>
            <Input
              id="ob-gemini"
              // A secret: masked on screen, kept out of the browser's form
              // history, and blanked from the page once saved.
              type="password"
              autoComplete="off"
              spellCheck={false}
              value={form.geminiApiKey}
              onChange={(e) => onChange({ ...form, geminiApiKey: e.target.value })}
              placeholder={geminiSaved ? "Saved with the tenant" : "AIza…"}
            />
            <p>
              AI Command, User Audit and the digest on Activity Reports use
              it. Everything else works without one, and you can add it later
              on the Tenants page. Get a
              key at{" "}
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
        </MoreInfo>

        {error && (
          <Alert variant="destructive" data-testid="setup-tenant-error">
            <AlertCircle className="h-4 w-4 text-danger" />
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}

        <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
          <p className="text-xs text-muted-foreground">
            {created
              ? works
                ? "Saved and connected."
                : "Saved. Fix what the check found, then save or check again."
              : "The check takes a few seconds."}
          </p>
          <Button onClick={onSave} disabled={checking} data-testid="setup-save-tenant">
            {checking ? <Loader2 className="animate-spin" /> : <Check />}
            {saving
              ? "Saving…"
              : created
                ? "Save changes and check again"
                : "Save and check the connection"}
          </Button>
        </div>

        {check && (
          <ScopePreflightPanel state={check} onRetry={onRecheck} onSwitchSet={onSwitchSet} />
        )}
      </CardContent>
    </Card>
  );
}

function FinishStep({
  tenant,
  check,
  stored,
  onCheck,
  onSwitchSet,
  onAddTenant,
  onFinish,
  finishing,
  ssoConfig,
  onOpenSso,
}: {
  /** The tenant this is about: the one added in this visit, else the active one. */
  tenant: { id: string; name: string } | null;
  check: PreflightState | null;
  /** What the last check found, when none has run in this visit. */
  stored: ReturnType<typeof useConnection>["health"];
  onCheck: () => void;
  onSwitchSet: (set: PermissionSet) => void;
  /** Null once this visit has made a tenant: further ones go on the Tenants page. */
  onAddTenant: (() => void) | null;
  onFinish: (to: string) => void;
  finishing: boolean;
  ssoConfig: PublicSsoConfig | null;
  onOpenSso: () => void;
}) {
  const works = check?.kind === "ok" && connectionIsHealthy(check.data);
  const preset = ssoConfig ? SSO_PROVIDER_PRESETS[ssoConfig.provider] : null;
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <PartyPopper className="h-5 w-5" />
          {works ? "You're connected" : "Finish"}
        </CardTitle>
        <CardDescription>
          {tenant ? (
            works ? (
              <>
                Open Admin can reach <strong>{tenant.name}</strong>. Here is a
                good first thing to do, and two optional ones.
              </>
            ) : (
              <>
                <strong>{tenant.name}</strong> is saved. The connection check
                below says whether Google lets Open Admin in.
              </>
            )
          ) : (
            <>There is no tenant yet.</>
          )}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-5">
        {!tenant && (
          <Alert variant="warning">
            <AlertCircle className="h-4 w-4 text-warning" />
            <AlertDescription>
              Connect a tenant first: Open Admin has nothing to work on yet.{" "}
              {onAddTenant && (
                <button type="button" className="underline font-medium" onClick={onAddTenant}>
                  Start with the key
                </button>
              )}
            </AlertDescription>
          </Alert>
        )}

        {tenant && (
          <div className="space-y-2">
            {check ? (
              <ScopePreflightPanel state={check} onRetry={onCheck} onSwitchSet={onSwitchSet} />
            ) : (
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border p-4">
                <div className="min-w-0">
                  <p className="text-sm font-medium">Connection to {tenant.name}</p>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    {stored
                      ? connectionIsHealthy(stored)
                        ? `All ${stored.granted.length} permissions were authorised when it was checked ${checkedAgo(stored.checkedAt)}.`
                        : `The check ${checkedAgo(stored.checkedAt)} found something to fix. Run it again to see what.`
                      : "Not checked yet."}
                  </p>
                </div>
                <Button variant="outline" size="sm" onClick={onCheck} data-testid="setup-check">
                  Check the connection
                </Button>
              </div>
            )}
          </div>
        )}

        {tenant && (
          <div className="rounded-lg border border-primary/25 bg-primary/5 p-4">
            <p className="flex items-center gap-2 text-sm font-semibold">
              <ShieldCheck className="h-4 w-4 text-primary" />
              Start with a Security Check
            </p>
            <p className="mt-1 text-xs text-muted-foreground">
              It reads your accounts and reports six common risks: accounts
              without 2-Step Verification, mail forwarded outside, apps with
              broad access and more. It only reads, and a fix always asks
              first.
            </p>
            <Button
              size="sm"
              className="mt-3"
              onClick={() => onFinish("/security-check")}
              disabled={finishing}
              data-testid="setup-first-action"
            >
              {finishing ? <Loader2 className="animate-spin" /> : null}
              Run a Security Check
              <ArrowRight />
            </Button>
          </div>
        )}

        <div className="grid gap-3 sm:grid-cols-2">
          <div className="rounded-lg border p-4 space-y-2">
            <p className="text-sm font-medium flex items-center gap-2">
              <KeyRound className="h-4 w-4" />
              Single sign-on
              <span className="text-xs font-normal text-muted-foreground">optional</span>
            </p>
            <p className="text-xs text-muted-foreground">
              {ssoConfig
                ? `${preset?.label ?? ssoConfig.provider}: ${
                    ssoConfig.enabled ? "enabled" : "saved, not enabled yet"
                  }.`
                : "Let admins sign in through your identity provider instead of sharing the Open Admin password."}
            </p>
            <Button
              size="sm"
              variant="outline"
              onClick={onOpenSso}
              data-testid="onboarding-sso-open"
            >
              {ssoConfig ? "Edit single sign-on" : "Set up single sign-on"}
            </Button>
          </div>

          <div className="rounded-lg border p-4 space-y-2">
            <p className="text-sm font-medium flex items-center gap-2">
              <Download className="h-4 w-4" />
              Configuration backup
              <span className="text-xs font-normal text-muted-foreground">optional</span>
            </p>
            <p className="text-xs text-muted-foreground">
              Export this setup to keep a copy or move it to another server.
              The full export holds the key, so store it like a password.
            </p>
            <Link
              href="/settings"
              className={cn(buttonVariants({ variant: "outline", size: "sm" }))}
            >
              Open App Settings
            </Link>
          </div>
        </div>

        {tenant && (
          <p className="text-xs text-muted-foreground">
            Managing more than one Workspace?{" "}
            {onAddTenant ? (
              <>
                <button
                  type="button"
                  className="rounded-sm underline outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/40"
                  onClick={onAddTenant}
                >
                  Add another tenant
                </button>{" "}
                with its own key, or do it on the{" "}
              </>
            ) : (
              <>Add the others, each with its own key, on the{" "}</>
            )}
            <Link href="/tenants" className="underline hover:text-foreground">
              Tenants page
            </Link>
            .
          </p>
        )}

        {works && (
          <p className="flex items-center gap-1.5 text-xs text-success-fg">
            <CheckCircle2 className="size-3.5 text-success" />
            Setup is complete. You can leave this page.
          </p>
        )}
      </CardContent>
    </Card>
  );
}
