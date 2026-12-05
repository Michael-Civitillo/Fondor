"use client";

import { useEffect, useState, useCallback } from "react";
import {
  setCurrentTenantState,
  notifyTenantsChanged,
  tenantStateGeneration,
  useCurrentTenant,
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
import type { PreflightResult } from "@/lib/preflight";

interface TenantsState {
  tenants: Tenant[];
  activeTenantId: string | null;
}

interface TenantForm {
  name: string;
  color: TenantColor;
  credentialsFile: string;
  adminEmail: string;
  geminiApiKey: string;
}

const defaultForm = (): TenantForm => ({
  name: "",
  color: "blue",
  credentialsFile: "",
  adminEmail: "",
  geminiApiKey: "",
});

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
  const [switching, setSwitching] = useState<string | null>(null);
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
    // lands while this list is in flight (the sidebar, another tab's
    // re-sync, a Switch button here), the answer describes the tenant that
    // was active BEFORE it, and applying it would silently undo the switch.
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
        if (tenantStateGeneration() !== genBefore) return;
        // Keep the module-scoped current tenant (used by tfetch's x-tenant-id
        // header and confirm dialogs) in sync with the server's active tenant.
        // After a delete this also adopts the server's newly-promoted active
        // tenant, so tfetch never keeps sending a now-deleted id.
        setCurrentTenantState(
          activeId,
          activeId ? tenants.find((t) => t.id === activeId) ?? null : null
        );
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

  function updateForm(
    f: TenantForm,
    setF: (v: TenantForm) => void,
    key: keyof TenantForm,
    value: string
  ) {
    setF({ ...f, [key]: value });
  }

  async function handleAdd() {
    setError(null);
    if (!form.name.trim()) return setError("Display name is required");
    if (!form.credentialsFile.trim())
      return setError("Service account JSON path is required");
    if (!form.adminEmail.trim()) return setError("Admin email is required");

    setSaving(true);
    try {
      const res = await fetch("/api/tenants", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: form.name,
          color: form.color,
          credentialsFile: form.credentialsFile,
          adminEmail: form.adminEmail,
          geminiApiKey: form.geminiApiKey || undefined,
        }),
      });
      const data = await res.json();
      if (!res.ok) return setError(data.error ?? "Failed to add tenant");
      setAdding(false);
      setForm(defaultForm());
      load();
      notifyTenantsChanged();
    } catch {
      setError("Could not reach the server.");
    } finally {
      setSaving(false);
    }
  }

  async function handleUpdate(id: string) {
    setError(null);
    if (!editForm.name.trim()) return setError("Display name is required");
    if (!editForm.credentialsFile.trim())
      return setError("Service account JSON path is required");
    if (!editForm.adminEmail.trim()) return setError("Admin email is required");

    setSaving(true);
    try {
      const res = await fetch(`/api/tenants/${id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: editForm.name,
          color: editForm.color,
          credentialsFile: editForm.credentialsFile,
          adminEmail: editForm.adminEmail,
          geminiApiKey: editForm.geminiApiKey || undefined,
        }),
      });
      const data = await res.json();
      if (!res.ok) return setError(data.error ?? "Failed to update tenant");
      setEditingId(null);
      // Don't keep a saved key in page state.
      setEditForm(defaultForm());
      load();
      notifyTenantsChanged();
    } catch {
      setError("Could not reach the server.");
    } finally {
      setSaving(false);
    }
  }

  async function handleDelete(id: string) {
    setSaving(true);
    // Clear a stale banner (matching handleAdd/handleUpdate) so a message from
    // an earlier failed attempt can't outlive a retry that succeeds.
    setError(null);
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
      setDeleteError("Could not reach the server.");
    } finally {
      setSaving(false);
    }
  }

  async function handleActivate(id: string) {
    if (switching !== null) return;
    setSwitching(id);
    // Clear a stale banner (matching handleAdd/handleUpdate) so a message from
    // an earlier failed attempt can't outlive a retry that succeeds.
    setError(null);
    try {
      const res = await fetch(`/api/tenants/${id}/activate`, { method: "POST" });
      if (res.ok) {
        setState((prev) => ({ ...prev, activeTenantId: id }));
        // Sync the module-scoped current tenant so subsequent operations (and
        // the tfetch x-tenant-id header) target the tenant just activated — not
        // the previously-selected one — without waiting for a reload.
        setCurrentTenantState(
          id,
          state.tenants.find((t) => t.id === id) ?? null
        );
      } else {
        const data = await res.json().catch(() => ({}));
        setError(data.error ?? "Failed to switch tenant");
      }
    } catch {
      setError("Could not reach the server.");
    } finally {
      setSwitching(null);
    }
  }

  // `fresh` skips the server's short per-tenant cache. A retry means the
  // operator just changed something in the Admin console and wants the real answer,
  // not the one from ten seconds ago.
  async function runPreflight(tenantId: string, fresh = false) {
    setPreflightByTenant((prev) => ({ ...prev, [tenantId]: { kind: "loading" } }));
    try {
      const res = await fetch(
        `/api/admin/preflight-scopes?tenantId=${encodeURIComponent(tenantId)}${
          fresh ? "&fresh=1" : ""
        }`,
        { headers: { "x-tenant-id": tenantId } }
      );
      const json = await res.json();
      if (!res.ok || !json.success) {
        setPreflightByTenant((prev) => ({
          ...prev,
          [tenantId]: {
            kind: "error",
            message: json.error ?? "The scope check failed.",
          },
        }));
        return;
      }
      setPreflightByTenant((prev) => ({
        ...prev,
        [tenantId]: { kind: "ok", data: json.data as PreflightResult },
      }));
    } catch {
      setPreflightByTenant((prev) => ({
        ...prev,
        [tenantId]: {
          kind: "error",
          message: "Could not reach the server.",
        },
      }));
    }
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
      credentialsFile: tenant.credentialsFile,
      adminEmail: tenant.adminEmail,
      // The key is never sent to the browser. Blank means "keep the existing
      // key"; the PUT route only overwrites it when a value is supplied.
      geminiApiKey: "",
    });
    setError(null);
  }

  return (
    <>
      <PageHeader
        title="Tenants"
        description="Add the Google Workspace environments you manage and choose which one to work in."
      />

      <PageBody width="narrow">
        <FeedbackAlert message={error ? { type: "error", text: error } : null} />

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
                    setError(null);
                  }}
                >
                  <Plus />
                  Add tenant
                </Button>
              </CardAction>
            )}
          </CardHeader>

          <CardContent className="space-y-3">
            {loading ? (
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
                        onChange={(key, val) =>
                          updateForm(editForm, setEditForm, key, val)
                        }
                        onSave={() => handleUpdate(tenant.id)}
                        onCancel={() => {
                          setEditingId(null);
                          setEditForm(defaultForm());
                          setError(null);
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
                              disabled={switching !== null}
                            >
                              {switching === tenant.id ? (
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
                            title="Check that every scope Open Admin needs is authorised in domain-wide delegation"
                          >
                            {preflight?.kind === "loading" ? (
                              <Loader2 className="animate-spin" />
                            ) : (
                              <ShieldCheck />
                            )}
                            {preflight ? "Hide scopes" : "Test scopes"}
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
                        onRetry={() => void runPreflight(tenant.id, true)}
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
                    onChange={(key, val) =>
                      updateForm(form, setForm, key, val)
                    }
                    onSave={handleAdd}
                    onCancel={() => {
                      setAdding(false);
                      setForm(defaultForm());
                      setError(null);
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
            label: "Service account JSON path",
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
  onSave,
  onCancel,
  saving,
  saveLabel,
}: {
  /** Keeps field ids apart when the add and edit forms are both open. */
  idPrefix: string;
  form: TenantForm;
  onChange: (key: keyof TenantForm, value: string) => void;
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
            onChange={(e) => onChange("name", e.target.value)}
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
                  onClick={() => onChange("color", color)}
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
        <Label htmlFor={`${idPrefix}-creds`}>
          Service account JSON path <span className="text-danger">*</span>
        </Label>
        <Input
          id={`${idPrefix}-creds`}
          value={form.credentialsFile}
          onChange={(e) => onChange("credentialsFile", e.target.value)}
          placeholder="/Users/me/key.json"
          className="font-mono"
          spellCheck={false}
        />
        <p className="text-xs text-muted-foreground">
          The full path to the key file on this server, such as{" "}
          <code className="font-mono">/Users/me/key.json</code> or{" "}
          <code className="font-mono">C:\creds\key.json</code>.
        </p>
      </div>

      <div className="space-y-2">
        <Label htmlFor={`${idPrefix}-admin`}>
          Admin email <span className="text-danger">*</span>
        </Label>
        <Input
          id={`${idPrefix}-admin`}
          type="email"
          value={form.adminEmail}
          onChange={(e) => onChange("adminEmail", e.target.value)}
          placeholder="admin@yourdomain.com"
        />
        <p className="text-xs text-muted-foreground">
          The super admin account Open Admin acts as.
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
          onChange={(e) => onChange("geminiApiKey", e.target.value)}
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
