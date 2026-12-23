"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Button, buttonVariants } from "@/components/ui/button";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { Separator } from "@/components/ui/separator";
import { FeedbackAlert } from "@/components/feedback-alert";
import { ConfirmActionDialog } from "@/components/confirm-action-dialog";
import { notifyTenantsChanged } from "@/lib/tenant-client";
import { CONFIG_BUNDLE_KIND } from "@/lib/app-config-types";
import { cn } from "@/lib/utils";
import { AlertTriangle, CheckCircle2, Download, FileUp, Loader2, Upload } from "lucide-react";

/**
 * Export / import of the whole Open Admin configuration (SSO settings + tenant
 * list) as a portable JSON bundle, for moving the app to another server.
 * Import is replace-not-merge and destructive, so it runs through the
 * standard typed-confirmation dialog.
 */

interface BundlePreview {
  exportedAt: string | null;
  includesSecrets: boolean;
  tenantCount: number;
  /** The first few tenants, as "name (admin)": what the server will act on. */
  tenantNames: string[];
  credentialFileCount: number;
  ssoIssuer: string | null;
  ssoEnabled: boolean;
  /** Who the bundle's single sign-on lets in, in a sentence; null without SSO. */
  ssoAccess: string | null;
  /** The bundle asks for the password form to be turned off. */
  ssoOnly: boolean;
  raw: unknown;
}

const strings = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x !== "") : [];

/** Who a bundle's single sign-on block lets in, said plainly. */
function describeSsoAccess(sso: Record<string, unknown>): string {
  if (sso.allowAnyIdpUser === true) return "anyone the identity provider signs in";
  const domains = strings(sso.allowedDomains);
  const emails = strings(sso.allowedEmails);
  const list = (items: string[]) =>
    items.slice(0, 5).join(", ") + (items.length > 5 ? ` and ${items.length - 5} more` : "");
  const parts = [
    domains.length > 0 ? `addresses at ${list(domains)}` : "",
    emails.length > 0 ? list(emails) : "",
  ].filter(Boolean);
  return parts.length > 0 ? parts.join("; and ") : "nobody (no domains or addresses are allowed)";
}

interface ImportOutcome {
  tenants: number;
  sso: boolean;
  credentialFiles: number;
  notes: string[];
  warnings: string[];
}

interface ServerStatus {
  tenants: number;
  ssoIssuer: string | null;
}

/** What this server has configured now, or null when it couldn't be read. */
async function readServerStatus(): Promise<ServerStatus | null> {
  try {
    const r = await fetch("/api/config", { cache: "no-store" });
    const data = r.ok ? await r.json() : null;
    if (typeof data?.tenantCount !== "number") return null;
    return {
      tenants: data.tenantCount,
      ssoIssuer: typeof data?.sso?.issuer === "string" ? data.sso.issuer : null,
    };
  } catch {
    return null;
  }
}

export function ConfigBackupPanel() {
  const [includeSecrets, setIncludeSecrets] = useState(true);
  const [currentTenants, setCurrentTenants] = useState<number | null>(null);
  const [currentSsoIssuer, setCurrentSsoIssuer] = useState<string | null>(null);
  // Whether the last read of this server's configuration succeeded. Until it
  // has, the server counts as configured: a failed read is not "empty".
  const [statusKnown, setStatusKnown] = useState(false);
  const [preview, setPreview] = useState<BundlePreview | null>(null);
  const [parseError, setParseError] = useState<string | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [importing, setImporting] = useState(false);
  const [outcome, setOutcome] = useState<ImportOutcome | null>(null);
  const [importError, setImportError] = useState<string | null>(null);
  const [exportConfirmOpen, setExportConfirmOpen] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  // Tenants whose key the bundle just downloaded does not hold.
  const [keysLeftOut, setKeysLeftOut] = useState<string[]>([]);
  // The picked file's name, shown beside the button that stands in for the
  // browser's own file control.
  const [fileName, setFileName] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  // With nothing configured yet (the restore-onto-new-server case) the import
  // is one click; only overwriting real config demands the typed phrase.
  // While current state is unknown — loading, or the read failed — err on the
  // guarded side.
  const freshServer = statusKnown && currentTenants === 0 && !currentSsoIssuer;

  const applyStatus = useCallback((status: ServerStatus | null) => {
    if (status) {
      setCurrentTenants(status.tenants);
      setCurrentSsoIssuer(status.ssoIssuer);
    }
    setStatusKnown(status !== null);
  }, []);

  /** Read what this server has now. Returns false when it couldn't. */
  const loadStatus = useCallback(async (): Promise<boolean> => {
    const status = await readServerStatus();
    applyStatus(status);
    return status !== null;
  }, [applyStatus]);

  useEffect(() => {
    let cancelled = false;
    readServerStatus().then((status) => {
      if (!cancelled) applyStatus(status);
    });
    return () => {
      cancelled = true;
    };
  }, [applyStatus]);

  function onFilePicked(file: File | null) {
    setPreview(null);
    setParseError(null);
    setOutcome(null);
    setImportError(null);
    setFileName(file?.name ?? null);
    if (!file) return;
    if (file.size > 8 * 1024 * 1024) {
      setParseError("The file is larger than 8 MB, so it is not an Open Admin configuration bundle.");
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const parsed = JSON.parse(String(reader.result));
        if (!parsed || typeof parsed !== "object" || parsed.kind !== CONFIG_BUNDLE_KIND) {
          setParseError(
            "This file is not an Open Admin configuration bundle (expected an export from App Settings)."
          );
          return;
        }
        const tenantList: unknown[] = Array.isArray(parsed?.tenants?.tenants)
          ? parsed.tenants.tenants
          : [];
        const sso =
          parsed?.app?.sso && typeof parsed.app.sso === "object"
            ? (parsed.app.sso as Record<string, unknown>)
            : null;
        setPreview({
          exportedAt:
            typeof parsed.exportedAt === "string" ? parsed.exportedAt : null,
          includesSecrets: parsed.includesSecrets === true,
          tenantCount: tenantList.length,
          tenantNames: tenantList.slice(0, 5).map((t) => {
            const r = (t ?? {}) as Record<string, unknown>;
            const name = typeof r.name === "string" ? r.name.slice(0, 100) : "(no name)";
            return typeof r.adminEmail === "string" ? `${name} (${r.adminEmail.slice(0, 320)})` : name;
          }),
          credentialFileCount:
            parsed.credentialFiles && typeof parsed.credentialFiles === "object"
              ? Object.keys(parsed.credentialFiles).length
              : 0,
          ssoIssuer: typeof sso?.issuer === "string" ? sso.issuer : null,
          ssoEnabled: sso?.enabled === true,
          ssoAccess: sso ? describeSsoAccess(sso) : null,
          ssoOnly: sso?.enabled === true && sso?.passwordLoginEnabled === false,
          raw: parsed,
        });
      } catch {
        setParseError("This file is not valid JSON, so it is not a configuration bundle.");
      }
    };
    reader.onerror = () => setParseError("Could not read the file.");
    reader.readAsText(file);
  }

  async function openImportDialog() {
    setImportError(null);
    // Decide whether to ask for the typed phrase from what the server has
    // now, not from what it had when the page opened.
    await loadStatus();
    setConfirmOpen(true);
  }

  async function runImport() {
    if (!preview) return;
    setImporting(true);
    setImportError(null);
    try {
      // The phrase goes only when the dialog collected it. On a server that
      // looked empty the request goes without, so if it has been configured
      // meanwhile the server refuses instead of being overwritten unasked.
      const res = await fetch("/api/config/import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...(preview.raw as Record<string, unknown>),
          ...(freshServer ? {} : { confirm: "REPLACE" }),
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        if (freshServer) {
          // Configured after all: show the guarded dialog, phrase and all.
          await loadStatus();
        }
        setImportError(data?.error ?? `Import failed (the server answered ${res.status})`);
        return;
      }
      setOutcome({
        tenants: data?.imported?.tenants ?? 0,
        sso: Boolean(data?.imported?.sso),
        credentialFiles: data?.imported?.credentialFiles ?? 0,
        notes: Array.isArray(data?.notes) ? data.notes : [],
        warnings: Array.isArray(data?.warnings) ? data.warnings : [],
      });
      setPreview(null);
      setFileName(null);
      if (fileRef.current) fileRef.current.value = "";
      setConfirmOpen(false);
      void loadStatus();
      // The sidebar tenant switcher shows live tenant state — tell it to refetch.
      notifyTenantsChanged();
    } catch {
      // The request may have reached the server: say so rather than guess.
      setImportError(
        "The server did not answer, so it is not known whether the configuration was replaced. Reload the page to see what this server has now before trying again."
      );
      void loadStatus();
      notifyTenantsChanged();
    } finally {
      setImporting(false);
    }
  }

  // The bundle with secrets is a POST behind a typed confirmation: one file
  // carries every private key the server holds, so it is a deliberate act
  // rather than a link that any page could point at.
  async function runExport() {
    setExporting(true);
    setExportError(null);
    setKeysLeftOut([]);
    try {
      const res = await fetch("/api/config/export", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ confirm: "EXPORT SECRETS" }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        setExportError(data?.error ?? "Export failed");
        return;
      }
      const blob = await res.blob();
      const without: unknown = JSON.parse(await blob.text())?.tenantsWithoutKey;
      setKeysLeftOut(Array.isArray(without) ? without.filter((n) => typeof n === "string") : []);
      const disposition = res.headers.get("content-disposition") ?? "";
      const match = /filename="([^"]+)"/.exec(disposition);
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download =
        match?.[1] ??
        `open-admin-config-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      setExportConfirmOpen(false);
    } catch {
      setExportError("Could not reach the server.");
    } finally {
      setExporting(false);
    }
  }

  return (
    <div className="space-y-6">
      <section className="space-y-3">
        <h3 className="text-sm font-semibold">Export</h3>
        <label className="flex cursor-pointer items-start gap-3 text-sm">
          <Checkbox
            className="mt-0.5"
            checked={includeSecrets}
            onChange={(e) => setIncludeSecrets(e.target.checked)}
          />
          <span>
            <span className="font-medium">Include secrets and key files</span>
            <span
              className={
                includeSecrets
                  ? "mt-1 block text-xs text-warning-fg"
                  : "mt-1 block text-xs text-muted-foreground"
              }
            >
              {includeSecrets
                ? "The file then contains live keys. Store it like a password."
                : "Without them, the keys have to be entered again after a restore."}
            </span>
          </span>
        </label>
        {includeSecrets ? (
          <Button
            variant="outline"
            onClick={() => {
              setExportError(null);
              setExportConfirmOpen(true);
            }}
          >
            <Download />
            Review &amp; export
          </Button>
        ) : (
          <a
            href="/api/config/export"
            className={cn(buttonVariants({ variant: "outline" }))}
            download
          >
            <Download />
            Export without secrets
          </a>
        )}
        <FeedbackAlert
          message={
            exportError && !exportConfirmOpen
              ? { type: "error", text: exportError }
              : null
          }
        />
        {keysLeftOut.length > 0 && (
          <Alert variant="warning" data-testid="export-keys-left-out">
            <AlertTriangle />
            <AlertDescription>
              The bundle was downloaded without the key of{" "}
              {keysLeftOut.slice(0, 5).join(", ")}
              {keysLeftOut.length > 5 ? ` and ${keysLeftOut.length - 5} more` : ""}: the file is
              missing on this server, or is not a service account key. A restore from this bundle
              needs that key put in place by hand. The Tenants page shows where it should be.
            </AlertDescription>
          </Alert>
        )}
      </section>

      <Separator />

      <section className="space-y-3">
        <h3 className="text-sm font-semibold">Import</h3>
        <div className="space-y-2">
          <Label htmlFor="config-bundle-file">Bundle file</Label>
          <input
            id="config-bundle-file"
            ref={fileRef}
            type="file"
            accept="application/json,.json"
            className="hidden"
            onChange={(e) => onFilePicked(e.target.files?.[0] ?? null)}
          />
          <div className="flex items-center gap-3">
            <Button
              type="button"
              variant="outline"
              onClick={() => fileRef.current?.click()}
            >
              <FileUp />
              Choose file
            </Button>
            <span
              className="min-w-0 truncate text-xs text-muted-foreground"
              title={fileName ?? undefined}
            >
              {fileName ?? "A bundle exported from App Settings"}
            </span>
          </div>
          <p className="text-xs text-muted-foreground">
            Importing replaces the single sign-on settings and every tenant on
            this server. It does not merge.
          </p>
        </div>

        <FeedbackAlert
          message={parseError ? { type: "error", text: parseError } : null}
        />

        {preview && (
          <div className="space-y-3 rounded-lg border bg-muted/40 p-3 text-sm">
            <p className="font-medium">Bundle contents</p>
            <ul className="space-y-1 text-xs text-muted-foreground">
              <li>
                Exported:{" "}
                {preview.exportedAt
                  ? new Date(preview.exportedAt).toLocaleString()
                  : "unknown"}
              </li>
              <li>
                Tenants: {preview.tenantCount}
                {currentTenants !== null &&
                  ` (this server currently has ${currentTenants})`}
                {preview.tenantNames.length > 0 && (
                  <>
                    {": "}
                    {preview.tenantNames.join(", ")}
                    {preview.tenantCount > preview.tenantNames.length &&
                      ` and ${preview.tenantCount - preview.tenantNames.length} more`}
                  </>
                )}
              </li>
              <li>
                Single sign-on:{" "}
                {preview.ssoIssuer
                  ? `${preview.ssoEnabled ? "enabled" : "configured but disabled"}, ${preview.ssoIssuer}`
                  : "not configured"}
              </li>
              {preview.ssoIssuer && preview.ssoEnabled && (
                <li>
                  Who can sign in with it: {preview.ssoAccess}.
                  {preview.ssoOnly
                    ? " The bundle turns the password form off; this server keeps it on until a test sign-in passes here."
                    : " The password form stays available too."}
                </li>
              )}
              <li>
                Service account key files:{" "}
                {preview.credentialFileCount > 0
                  ? `${preview.credentialFileCount} included (written to disk on import)`
                  : "none included"}
              </li>
              <li>Secrets included: {preview.includesSecrets ? "yes" : "no"}</li>
            </ul>
            <Button onClick={() => void openImportDialog()} disabled={importing}>
              {importing ? <Loader2 className="animate-spin" /> : <Upload />}
              Review &amp; import
            </Button>
          </div>
        )}

        <FeedbackAlert
          message={
            importError && !confirmOpen
              ? { type: "error", text: importError }
              : null
          }
        />

        {outcome && (
          <Alert variant="success">
            <CheckCircle2 />
            <AlertDescription>
              <p>
                Imported {outcome.tenants} tenant
                {outcome.tenants === 1 ? "" : "s"}
                {outcome.sso ? " and the single sign-on settings" : ""}
                {outcome.credentialFiles > 0
                  ? `, and wrote ${outcome.credentialFiles} key file${
                      outcome.credentialFiles === 1 ? "" : "s"
                    } to disk`
                  : ""}
                .
              </p>
              {outcome.notes.length > 0 && (
                <ul className="mt-2 list-disc list-inside space-y-1 text-xs">
                  {outcome.notes.map((n, i) => (
                    <li key={i}>{n}</li>
                  ))}
                </ul>
              )}
              {outcome.warnings.length > 0 && (
                <ul className="mt-2 list-disc list-inside space-y-1 text-xs text-warning-fg">
                  {outcome.warnings.map((w, i) => (
                    <li key={i}>{w}</li>
                  ))}
                </ul>
              )}
            </AlertDescription>
          </Alert>
        )}
      </section>

      <ConfirmActionDialog
        open={confirmOpen}
        // Not while it runs: closing would not stop it.
        onOpenChange={(o) => !importing && setConfirmOpen(o)}
        title={
          freshServer
            ? "Restore configuration from bundle"
            : "Replace this server's configuration"
        }
        summary={
          freshServer
            ? "Nothing is configured here yet, so the bundle just fills everything in."
            : "The bundle becomes the new configuration. The current single sign-on settings and every existing tenant are overwritten."
        }
        tenant={null}
        changes={[
          {
            label: "Tenants",
            before:
              currentTenants !== null ? `${currentTenants} configured` : null,
            after: `${preview?.tenantCount ?? 0} from bundle`,
            emphasis: !freshServer,
          },
          {
            label: "Single sign-on",
            before: currentSsoIssuer ?? "not configured",
            after: preview?.ssoIssuer
              ? `${preview.ssoIssuer}${preview.ssoEnabled ? `, letting in ${preview.ssoAccess}` : ", turned off"}`
              : "not configured",
            emphasis: Boolean(preview?.ssoEnabled),
          },
          {
            label: "Service account key files",
            after:
              (preview?.credentialFileCount ?? 0) > 0
                ? `${preview?.credentialFileCount} written to disk`
                : "none included in the bundle",
          },
        ]}
        warnings={
          freshServer ? undefined : (
            <p>
              This cannot be undone from here. Consider exporting the current
              configuration first, to fall back on.
              {!statusKnown &&
                " This server's current configuration could not be read, so it is treated as configured."}
            </p>
          )
        }
        error={importError}
        // A fresh server has nothing to lose — restoring there is one click.
        // Overwriting a configured server keeps the typed guard.
        severity={freshServer ? "medium" : "high"}
        confirmPhrase={freshServer ? undefined : "REPLACE"}
        confirmLabel={
          importError ? "Try again" : freshServer ? "Restore" : "Import bundle"
        }
        busy={importing}
        onConfirm={runImport}
      />

      <ConfirmActionDialog
        open={exportConfirmOpen}
        onOpenChange={(o) => !exporting && setExportConfirmOpen(o)}
        error={exportError}
        title="Export configuration with secrets"
        summary="One file will hold every service account private key, the single sign-on client secret and every Gemini key this server has."
        tenant={null}
        severity="high"
        confirmPhrase="EXPORT SECRETS"
        confirmLabel={exportError ? "Try again" : "Download bundle"}
        busy={exporting}
        changes={[
          {
            label: "Tenants",
            after:
              currentTenants !== null
                ? `${currentTenants} with their key files`
                : "all configured tenants with their key files",
          },
          {
            label: "Single sign-on",
            after: currentSsoIssuer
              ? `${currentSsoIssuer} with its client secret`
              : "not configured",
          },
          {
            label: "Handling",
            after:
              "Anyone holding the file can act as this app. Store it like a password.",
            emphasis: true,
          },
        ]}
        onConfirm={runExport}
      />
    </div>
  );
}
