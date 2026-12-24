"use client";

import { useEffect, useState, useCallback } from "react";
import { MAY_BE_DONE } from "@/lib/job-request";
import {
  switchTenant,
  syncCurrentTenant,
  notifyTenantsChanged,
  tenantStateGeneration,
  useCurrentTenant,
  useSwitchFailure,
  useSwitchingTo,
  type SwitchFailure,
} from "@/lib/tenant-client";
import Link from "next/link";
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Button, buttonVariants } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Separator } from "@/components/ui/separator";
import { PageBody, PageHeader } from "@/components/page-header";
import { EmptyState } from "@/components/empty-state";
import { FeedbackAlert } from "@/components/feedback-alert";
import {
  Building2,
  Plus,
  Trash2,
  Pencil,
  Check,
  ArrowRight,
  ArrowRightLeft,
  ShieldCheck,
  Loader2,
} from "lucide-react";
import { cn } from "@/lib/utils";
import {
  TENANT_COLORS,
  TENANT_COLOR_CLASSES,
  tenantColorClasses,
  type Tenant,
  type TenantColor,
} from "@/lib/tenants";
import { ConfirmActionDialog } from "@/components/confirm-action-dialog";
import {
  ScopePreflightPanel,
  type PreflightState,
} from "@/components/scope-preflight-panel";
import {
  KeyFileField,
  keyRequestFields,
  type KeyChoice,
} from "@/components/key-file-field";
import { runConnectionCheck } from "@/lib/connection-client";
import {
  PERMISSION_SETS,
  scopesForSet,
  type PermissionSet,
} from "@/lib/required-scopes";

interface TenantsState {
  tenants: Tenant[];
  activeTenantId: string | null;
}

interface TenantForm {
  name: string;
  color: TenantColor;
  /** The key: a file chosen here, or the path of one on the server. */
  key: KeyChoice;
  adminEmail: string;
  geminiApiKey: string;
  permissionSet: PermissionSet;
}

const defaultForm = (): TenantForm => ({
  name: "",
  color: "blue",
  key: { kind: "none" },
  adminEmail: "",
  geminiApiKey: "",
  permissionSet: "full",
});

/** What is wrong with the key part of a form, before it is sent. */
function keyProblem(key: KeyChoice): string | null {
  if (key.kind === "none") return "Choose the service account key file.";
  if (key.kind === "path" && !key.path.trim()) {
    return "Enter the path of the key file on the server, or upload the file.";
  }
  return null;
}

export default function TenantsPage() {
  const [state, setState] = useState<TenantsState>({
    tenants: [],
    activeTenantId: null,
  });
  const [loading, setLoading] = useState(true);
  // Whether the list has ever arrived. Until it has, an empty list means
  // "not known", not "no tenants".
  const [loaded, setLoaded] = useState(false);
  const [adding, setAdding] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [form, setForm] = useState<TenantForm>(defaultForm());
  const [editForm, setEditForm] = useState<TenantForm>(defaultForm());
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  // The tenant a switch is going to, begun here or in the sidebar.
  const switchingTo = useSwitchingTo();
  // A switch begun on this page that did not go through, in the words it was
  // refused with. Said for as long as it is this page's news: until the page
  // does something else (clearBanner), and for as long as the tab keeps the
  // failure, which is until the next switch begins, from either control, or
  // the tab has moved. (Kept by the page alone, the sentence stayed after a
  // second try from the sidebar had gone through. Read from what the tab
  // keeps alone, a switch refused on another page long before was this
  // page's news when it was opened, and stayed over its own later successes.)
  const [ownFailure, setOwnFailure] = useState<SwitchFailure | null>(null);
  const switchFailed = useSwitchFailure();
  const switchMessage =
    ownFailure === null || ownFailure !== switchFailed
      ? null
      : ownFailure.error ||
        (ownFailure.answered
          ? "Failed to switch tenant"
          : // Not "could not reach the server": it may have been reached. It was
            // not on that tenant when it was asked, and this tab is certainly not.
            "No answer came back from the server, so this tab is still on the tenant it was on. Try again.");
  /** Empty the banner: what it said is over once the page begins something else. */
  const clearBanner = () => {
    setError(null);
    setOwnFailure(null);
  };
  const [deleteTarget, setDeleteTarget] = useState<Tenant | null>(null);
  // A failed delete is shown in the dialog that started it.
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [preflightByTenant, setPreflightByTenant] = useState<
    Record<string, PreflightState>
  >({});

  // The tenant the rest of the app is on right now. The sidebar can switch
  // it without this page knowing, so the "Active" badge follows it.
  const { id: currentTenantId } = useCurrentTenant();

  const fetchTenants = useCallback(() => {
    // Snapshot the tenant-state generation before the round trip: if a switch
    // lands while this list is in flight (the sidebar, a Switch button here),
    // the answer describes the tenant that was active BEFORE it, and applying
    // it would silently undo the switch.
    const genBefore = tenantStateGeneration();
    return fetch("/api/tenants")
      .then(async (r) => {
        // An error response must not be read as an empty tenant list: that
        // renders "No tenants configured yet" over a working config AND
        // nulls the global tenant pin, retargeting subsequent requests.
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      })
      .then((data) => {
        const tenants: Tenant[] = data.tenants ?? [];
        const activeId: string | null = data.activeTenantId ?? null;
        setState({ tenants, activeTenantId: activeId });
        setLoaded(true);
        // The tenant the rest of the app is on: its latest details, or, when
        // it was just deleted, the one the server made active instead, so
        // tfetch never keeps sending an id that is gone.
        syncCurrentTenant(tenants, activeId, genBefore);
      })
      .catch(() => setError("Could not load the tenants."))
      .finally(() => setLoading(false));
  }, []);

  const load = useCallback(() => {
    setLoading(true);
    return fetchTenants();
  }, [fetchTenants]);

  // `loading` starts out true, so the first load only has to fetch.
  useEffect(() => {
    void fetchTenants();
  }, [fetchTenants]);

  async function handleAdd() {
    clearBanner();
    if (!form.name.trim()) return setError("Give the tenant a name.");
    const problem = keyProblem(form.key);
    if (problem) return setError(problem);
    if (!form.adminEmail.trim()) return setError("Enter the admin email.");

    setSaving(true);
    try {
      const res = await fetch("/api/tenants", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: form.name,
          color: form.color,
          adminEmail: form.adminEmail,
          geminiApiKey: form.geminiApiKey || undefined,
          permissionSet: form.permissionSet,
          ...keyRequestFields(form.key),
        }),
      });
      const data = await res.json();
      if (!res.ok) return setError(data.error ?? "The tenant could not be added.");
      setAdding(false);
      // Neither secret stays in page state once saved.
      setForm(defaultForm());
      load();
      notifyTenantsChanged();
      // A new tenant is checked straight away, so a wrong address or a
      // missing approval shows now and not on the first real operation.
      if (typeof data?.tenant?.id === "string") void runPreflight(data.tenant.id);
    } catch {
      setError(MAY_BE_DONE);
    } finally {
      setSaving(false);
    }
  }

  async function handleUpdate(id: string) {
    clearBanner();
    if (!editForm.name.trim()) return setError("Give the tenant a name.");
    const problem = keyProblem(editForm.key);
    if (problem) return setError(problem);
    if (!editForm.adminEmail.trim()) return setError("Enter the admin email.");

    setSaving(true);
    try {
      const res = await fetch(`/api/tenants/${id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: editForm.name,
          color: editForm.color,
          adminEmail: editForm.adminEmail,
          geminiApiKey: editForm.geminiApiKey || undefined,
          permissionSet: editForm.permissionSet,
          ...keyRequestFields(editForm.key),
        }),
      });
      const data = await res.json();
      if (!res.ok) return setError(data.error ?? "The changes could not be saved.");
      const before = state.tenants.find((t) => t.id === id);
      const connectionChanged =
        !before ||
        before.adminEmail !== data?.tenant?.adminEmail ||
        before.credentialsFile !== data?.tenant?.credentialsFile ||
        (before.permissionSet ?? "full") !== (data?.tenant?.permissionSet ?? "full");
      setEditingId(null);
      // Don't keep a saved key in page state.
      setEditForm(defaultForm());
      load();
      notifyTenantsChanged();
      // Anything that changes how Open Admin reaches Google is checked again.
      if (connectionChanged) void runPreflight(id);
    } catch {
      setError(MAY_BE_DONE);
    } finally {
      setSaving(false);
    }
  }

  /** Google has authorised the other permission list: make the tenant match. */
  async function switchPermissionSet(id: string, set: PermissionSet) {
    clearBanner();
    try {
      const res = await fetch(`/api/tenants/${id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ permissionSet: set }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        return setError(data.error ?? "The tenant could not be changed.");
      }
      load();
      notifyTenantsChanged();
      void runPreflight(id);
    } catch {
      setError(MAY_BE_DONE);
    }
  }

  async function handleDelete(id: string) {
    setSaving(true);
    // Clear a stale banner (matching handleAdd/handleUpdate) so a message from
    // an earlier failed attempt can't outlive a retry that succeeds.
    clearBanner();
    setDeleteError(null);
    try {
      const res = await fetch(`/api/tenants/${id}`, { method: "DELETE" });
      if (res.ok) {
        setDeleteTarget(null);
        // load() refetches and adopts the server's newly-promoted active tenant
        // into the module state, so if we just deleted the pinned tenant, tfetch
        // stops sending its (now-rejected) id.
        load();
        notifyTenantsChanged();
      } else {
        const data = await res.json();
        setDeleteError(data.error ?? "Failed to delete tenant");
      }
    } catch {
      setDeleteError(MAY_BE_DONE);
    } finally {
      setSaving(false);
    }
  }

  async function handleActivate(id: string) {
    if (switchingTo !== null) return;
    // Clear a stale banner (matching handleAdd/handleUpdate) so a message from
    // an earlier failed attempt can't outlive a retry that succeeds.
    clearBanner();
    // Moves the module-scoped current tenant too, so that what follows (and
    // the tfetch x-tenant-id header) is for the tenant just activated, and not
    // the one before it, without waiting for a reload.
    const result = await switchTenant(id, state.tenants.find((t) => t.id === id) ?? null);
    if (result?.ok) setState((prev) => ({ ...prev, activeTenantId: id }));
    // The very failure that the tab keeps: the banner goes when that does.
    else if (result) setOwnFailure(result);
  }

  // Always a real check: this runs when a tenant was just saved or when the
  // operator asked for one, having changed something in the Admin console.
  // The result is also what the dashboard and the page notices show.
  async function runPreflight(tenantId: string) {
    setPreflightByTenant((prev) => ({ ...prev, [tenantId]: { kind: "loading" } }));
    const outcome = await runConnectionCheck(tenantId);
    // Started again since: that check's answer is the one to show.
    if (!outcome) return;
    const shown: PreflightState = outcome.ok
      ? { kind: "ok", data: outcome.result }
      : { kind: "error", message: outcome.error };
    // Unless it was hidden while it ran.
    setPreflightByTenant((prev) => (tenantId in prev ? { ...prev, [tenantId]: shown } : prev));
  }

  function dismissPreflight(tenantId: string) {
    setPreflightByTenant((prev) => {
      const next = { ...prev };
      delete next[tenantId];
      return next;
    });
  }

  function startEdit(tenant: Tenant) {
    setEditingId(tenant.id);
    setEditForm({
      name: tenant.name,
      color: tenant.color,
      // The path it has now. Sent back unchanged, it is left as it is.
      key: { kind: "path", path: tenant.credentialsFile, facts: null },
      adminEmail: tenant.adminEmail,
      // The key is never sent to the browser. Blank means "keep the existing
      // key"; the PUT route only overwrites it when a value is supplied.
      geminiApiKey: "",
      permissionSet: tenant.permissionSet === "audit" ? "audit" : "full",
    });
    clearBanner();
  }

  return (
    <>
      <PageHeader
        title="Tenants"
        description="Add the Google Workspace environments you manage and choose which one to work in."
      />

      <PageBody width="narrow">
        <FeedbackAlert
          message={error || switchMessage ? { type: "error", text: (error || switchMessage)! } : null}
        />

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Building2 />
              Configured tenants
            </CardTitle>
            <CardDescription>
              Everything you do runs in the active tenant. Nothing carries over
              between tenants.
            </CardDescription>
            {!adding && (
              <CardAction>
                <Button
                  size="sm"
                  onClick={() => {
                    setAdding(true);
                    clearBanner();
                  }}
                >
                  <Plus />
                  Add tenant
                </Button>
              </CardAction>
            )}
          </CardHeader>

          <CardContent className="space-y-3">
            {/* Only the first time: a list being fetched again stays, and with
                it any form that is open in it. */}
            {loading && !loaded ? (
              <div className="flex items-center justify-center gap-2 py-8 text-sm text-muted-foreground">
                <Loader2 className="size-4 animate-spin" />
                Loading tenants…
              </div>
            ) : state.tenants.length === 0 && !adding ? (
              // After a failed load the banner above says so; this stays blank.
              loaded && (
                <div className="pb-4 text-center">
                  <EmptyState className="pb-4">
                    No tenants yet. Add one here, or let the Setup guide walk
                    you through it.
                  </EmptyState>
                  <Link
                    href="/setup"
                    className={cn(buttonVariants({ variant: "outline", size: "sm" }))}
                  >
                    Open the Setup guide
                    <ArrowRight />
                  </Link>
                </div>
              )
            ) : (
              state.tenants.map((tenant, idx) => {
                const tc = tenantColorClasses(tenant.color);
                const isActive =
                  tenant.id === (currentTenantId ?? state.activeTenantId);
                const isEditing = editingId === tenant.id;
                const preflight = preflightByTenant[tenant.id];

                return (
                  <div key={tenant.id}>
                    {idx > 0 && <Separator className="mb-3" />}
                    {isEditing ? (
                      <TenantFormFields
                        idPrefix="edit-tenant"
                        form={editForm}
                        onChange={(patch) => setEditForm((f) => ({ ...f, ...patch }))}
                        editing
                        replacesCopy={tenant.keyUploaded}
                        onSave={() => handleUpdate(tenant.id)}
                        onCancel={() => {
                          setEditingId(null);
                          setEditForm(defaultForm());
                          clearBanner();
                        }}
                        saving={saving}
                        saveLabel="Save changes"
                      />
                    ) : (
                      <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-2">
                        <div className="flex min-w-0 flex-1 basis-56 items-start gap-3">
                          <span
                            aria-hidden
                            className={cn(
                              "mt-1 size-3 shrink-0 rounded-full",
                              tc.dot
                            )}
                          />
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-2">
                              <p className="text-sm font-semibold">
                                {tenant.name}
                              </p>
                              {isActive && (
                                <Badge
                                  variant="outline"
                                  className={cn(tc.bg, tc.text, tc.border)}
                                >
                                  Active
                                </Badge>
                              )}
                              {tenant.permissionSet === "audit" && (
                                <Badge variant="outline">Audits only</Badge>
                              )}
                            </div>
                            <p
                              className="mt-0.5 truncate text-xs text-muted-foreground"
                              title={tenant.adminEmail}
                            >
                              {tenant.adminEmail}
                            </p>
                            <p
                              className="truncate font-mono text-xs text-muted-foreground"
                              title={tenant.credentialsFile}
                            >
                              {tenant.credentialsFile}
                            </p>
                          </div>
                        </div>
                        <div className="flex shrink-0 items-center gap-1">
                          {!isActive && (
                            <Button
                              variant="outline"
                              size="sm"
                              aria-label={`Switch to ${tenant.name}`}
                              onClick={() => handleActivate(tenant.id)}
                              // One switch at a time: two in flight can land
                              // in either order and leave the app on the one
                              // clicked first.
                              disabled={switchingTo !== null}
                            >
                              {switchingTo === tenant.id ? (
                                <Loader2 className="animate-spin" />
                              ) : (
                                <ArrowRightLeft />
                              )}
                              Switch
                            </Button>
                          )}
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => {
                              if (preflight) dismissPreflight(tenant.id);
                              else void runPreflight(tenant.id);
                            }}
                            disabled={preflight?.kind === "loading"}
                            title="Ask Google whether this tenant's key, admin address and permissions all work"
                          >
                            {preflight?.kind === "loading" ? (
                              <Loader2 className="animate-spin" />
                            ) : (
                              <ShieldCheck />
                            )}
                            {preflight ? "Hide check" : "Check connection"}
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon-sm"
                            aria-label={`Edit ${tenant.name}`}
                            onClick={() => startEdit(tenant)}
                          >
                            <Pencil />
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon-sm"
                            aria-label={`Delete ${tenant.name}`}
                            onClick={() => {
                              setDeleteError(null);
                              setDeleteTarget(tenant);
                            }}
                          >
                            <Trash2 className="text-danger" />
                          </Button>
                        </div>
                      </div>
                    )}
                    {preflight && !isEditing && (
                      <ScopePreflightPanel
                        state={preflight}
                        onRetry={() => void runPreflight(tenant.id)}
                        onSwitchSet={(set) => void switchPermissionSet(tenant.id, set)}
                      />
                    )}
                  </div>
                );
              })
            )}

            {adding && (
              <>
                {state.tenants.length > 0 && <Separator />}
                <div className="space-y-3">
                  <p className="text-sm font-semibold">New tenant</p>
                  <TenantFormFields
                    idPrefix="new-tenant"
                    form={form}
                    onChange={(patch) => setForm((f) => ({ ...f, ...patch }))}
                    onSave={handleAdd}
                    onCancel={() => {
                      setAdding(false);
                      setForm(defaultForm());
                      clearBanner();
                    }}
                    saving={saving}
                    saveLabel="Add tenant"
                  />
                </div>
              </>
            )}
          </CardContent>
        </Card>
      </PageBody>

      <ConfirmActionDialog
        open={!!deleteTarget}
        onOpenChange={(o) => {
          if (saving || o) return;
          setDeleteError(null);
          setDeleteTarget(null);
        }}
        title="Delete tenant"
        summary="This only removes the tenant from Open Admin. Nothing changes in Google Workspace."
        tenant={null}
        severity="medium"
        confirmLabel={deleteError ? "Try again" : "Delete tenant"}
        busy={saving}
        error={deleteError}
        changes={[
          { label: "Display name", after: deleteTarget?.name ?? "" },
          { label: "Admin email", after: deleteTarget?.adminEmail ?? "" },
          {
            // Open Admin's own copy of an uploaded key goes with the last
            // tenant that uses it. A file somebody put there stays.
            label: !deleteTarget?.keyUploaded
              ? "Key file (left on the server)"
              : state.tenants.some(
                    (t) =>
                      t.id !== deleteTarget.id &&
                      t.credentialsFile === deleteTarget.credentialsFile
                  )
                ? "Key file (kept, another tenant uses it)"
                : "Key file (deleted from the server too)",
            after: deleteTarget?.credentialsFile ?? "",
          },
        ]}
        onConfirm={() => {
          if (deleteTarget) void handleDelete(deleteTarget.id);
        }}
      />
    </>
  );
}

function TenantFormFields({
  idPrefix,
  form,
  onChange,
  editing = false,
  replacesCopy = false,
  onSave,
  onCancel,
  saving,
  saveLabel,
}: {
  /** Keeps field ids apart when the add and edit forms are both open. */
  idPrefix: string;
  form: TenantForm;
  /**
   * The fields that changed, and only those. The key field answers a while
   * after it was asked (it checks a path with the server), and a whole form
   * from back then would undo whatever was typed since.
   */
  onChange: (patch: Partial<TenantForm>) => void;
  /** True for a tenant that exists: its key starts as the path it has. */
  editing?: boolean;
  /** The key being replaced is Open Admin's own copy, and goes with the change. */
  replacesCopy?: boolean;
  onSave: () => void;
  onCancel: () => void;
  saving: boolean;
  saveLabel: string;
}) {
  return (
    <div className="space-y-4 rounded-lg border bg-muted/30 p-4">
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <div className="space-y-2">
          <Label htmlFor={`${idPrefix}-name`}>
            Display name <span className="text-danger">*</span>
          </Label>
          <Input
            id={`${idPrefix}-name`}
            value={form.name}
            onChange={(e) => onChange({ name: e.target.value })}
            placeholder="Production"
          />
        </div>
        <div className="space-y-2">
          <Label id={`${idPrefix}-colour`}>Colour</Label>
          <div
            role="group"
            aria-labelledby={`${idPrefix}-colour`}
            className="flex h-9 items-center gap-2"
          >
            {TENANT_COLORS.map((color) => {
              const tc = TENANT_COLOR_CLASSES[color];
              const selected = form.color === color;
              return (
                <button
                  key={color}
                  type="button"
                  onClick={() => onChange({ color })}
                  title={color}
                  aria-label={color}
                  aria-pressed={selected}
                  className={cn(
                    "size-5 rounded-full outline-none transition-transform focus-visible:ring-3 focus-visible:ring-ring/40",
                    tc.dot,
                    selected
                      ? "scale-125 ring-2 ring-foreground ring-offset-1"
                      : "hover:scale-110"
                  )}
                />
              );
            })}
          </div>
        </div>
      </div>

      <div className="space-y-2">
        <Label id={`${idPrefix}-key`}>
          Service account key <span className="text-danger">*</span>
        </Label>
        <div role="group" aria-labelledby={`${idPrefix}-key`}>
          <KeyFileField
            value={form.key}
            onChange={(key) => onChange({ key })}
            startWithPath={editing}
            replacesCopy={replacesCopy}
          />
        </div>
      </div>

      <div className="space-y-2">
        <Label htmlFor={`${idPrefix}-admin`}>
          Admin email <span className="text-danger">*</span>
        </Label>
        <Input
          id={`${idPrefix}-admin`}
          type="email"
          value={form.adminEmail}
          onChange={(e) => onChange({ adminEmail: e.target.value })}
          placeholder="admin@yourdomain.com"
        />
        <p className="text-xs text-muted-foreground">
          The super admin account Open Admin acts as.
        </p>
      </div>

      <div className="space-y-2">
        <Label id={`${idPrefix}-set`}>Permissions</Label>
        <div
          role="radiogroup"
          aria-labelledby={`${idPrefix}-set`}
          className="grid gap-2 sm:grid-cols-2"
        >
          {PERMISSION_SETS.map((option) => {
            const selected = form.permissionSet === option.id;
            return (
              <button
                key={option.id}
                type="button"
                role="radio"
                aria-checked={selected}
                onClick={() => onChange({ permissionSet: option.id })}
                className={cn(
                  "flex flex-col justify-start rounded-lg border bg-card p-2.5 text-left outline-none transition-colors focus-visible:ring-3 focus-visible:ring-ring/40",
                  selected ? "border-primary bg-primary/5" : "hover:border-foreground/20"
                )}
              >
                <span className="flex items-center justify-between gap-2 text-sm font-medium">
                  {option.name}
                  <span className="text-xs font-normal text-muted-foreground">
                    {scopesForSet(option.id).length} permissions
                  </span>
                </span>
                <span className="mt-0.5 block text-xs text-muted-foreground">
                  {option.summary}
                </span>
              </button>
            );
          })}
        </div>
        <p className="text-xs text-muted-foreground">
          This has to match the list authorised for the service account in
          Google. Saving checks the connection, and the check offers a link
          that fills the list in.
        </p>
      </div>

      <div className="space-y-2">
        <Label htmlFor={`${idPrefix}-gemini`}>
          Gemini API key{" "}
          <span className="font-normal text-muted-foreground">(optional)</span>
        </Label>
        <Input
          id={`${idPrefix}-gemini`}
          // A secret: masked on screen, and kept out of the browser's form
          // history. It is cleared from the page once saved.
          type="password"
          autoComplete="off"
          spellCheck={false}
          value={form.geminiApiKey}
          onChange={(e) => onChange({ geminiApiKey: e.target.value })}
        />
        <p className="text-xs text-muted-foreground">
          Leave blank to keep the saved key. With none saved, the server&apos;s{" "}
          <code className="font-mono">GOOGLE_GENERATIVE_AI_API_KEY</code> is
          used.
        </p>
      </div>

      <div className="flex flex-wrap gap-2">
        <Button onClick={onSave} disabled={saving}>
          {saving ? <Loader2 className="animate-spin" /> : <Check />}
          {saveLabel}
        </Button>
        <Button variant="outline" onClick={onCancel} disabled={saving}>
          Cancel
        </Button>
      </div>
    </div>
  );
}
