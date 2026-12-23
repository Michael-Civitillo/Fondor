"use client";

import { useEffect, useRef, useState } from "react";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Label } from "@/components/ui/label";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Textarea } from "@/components/ui/textarea";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { PageBody, PageHeader } from "@/components/page-header";
import { FeedbackAlert } from "@/components/feedback-alert";
import {
  Layers,
  Loader2,
  Upload,
  Play,
  Download,
  X,
  CheckCircle2,
  XCircle,
  Circle,
  AlertTriangle,
} from "lucide-react";
import { tfetch, useCurrentTenant, tenantPinProblem } from "@/lib/tenant-client";
import { sentence, SIGNED_OUT } from "@/lib/job-request";
import { useLeaveGuard } from "@/lib/use-leave-guard";
import { ConfirmActionDialog } from "@/components/confirm-action-dialog";
import {
  confirmPhraseFor,
  duplicateRows,
  OPERATIONS,
  readBulkInput,
  rowProblem,
  type OperationDef,
  type OperationId,
} from "@/lib/bulk-operations";

/** What the operation picker shows for each choice once it is picked. */
const OPERATION_LABELS = Object.fromEntries(
  Object.entries(OPERATIONS).map(([id, def]) => [id, def.label])
);

const MAX_ROWS = 500;
const MAX_FILE_BYTES = 1024 * 1024;

type RowStatus = "invalid" | "pending" | "running" | "success" | "error" | "unknown";

interface BulkRow {
  index: number;
  cells: string[];
  status: RowStatus;
  error?: string;
}

function csvCell(c: string): string {
  let v = c;
  // Guard against spreadsheet formula injection when the export is opened
  // in Excel/Sheets: prefix risky leading characters with a quote.
  if (/^[=+\-@\t\r]/.test(v)) v = `'${v}`;
  return v.replace(/"/g, '""');
}

function downloadCsv(filename: string, content: string) {
  const blob = new Blob([content], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

export default function BulkOperations() {
  const { tenant, id: tenantId } = useCurrentTenant();

  const [operation, setOperation] = useState<OperationId>("delegation_add");
  const [csvText, setCsvText] = useState("");
  const [rows, setRows] = useState<BulkRow[]>([]);
  const [parseError, setParseError] = useState<string | null>(null);
  const [parseNote, setParseNote] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  // For the tenant effect, which must leave a run and its results alone.
  const runningRef = useRef(false);
  // The tenant the run in progress, or the last one, belongs to.
  const [runTenant, setRunTenant] = useState<string | null>(null);
  const [ran, setRan] = useState(false);
  // Cancel asked for: the row in flight finishes, no new row starts.
  const [stopping, setStopping] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [message, setMessage] = useState<{
    type: "success" | "error";
    text: string;
  } | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const cancelRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);
  // Pending debounced preview rebuild (see schedulePreview).
  const previewTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const tenantIdRef = useRef(tenantId);
  tenantIdRef.current = tenantId;

  const stopForGood = () => {
    cancelRef.current = true;
    abortRef.current?.abort();
    if (previewTimer.current) clearTimeout(previewTimer.current);
  };
  useEffect(() => stopForGood, []);
  useLeaveGuard(
    running
      ? "The run is still going. Leave this page and the rows that are left don't run, and the results so far are lost?"
      : null,
    stopForGood
  );

  // A preview built under tenant A must not be runnable against tenant B. A
  // run that is going is left alone: its requests are pinned to its tenant,
  // and wiping the page would stop it half-way without a word about which
  // rows were done.
  useEffect(() => {
    if (runningRef.current) return;
    setRows([]);
    setRan(false);
    setRunTenant(null);
    setParseError(null);
    setParseNote(null);
  }, [tenantId]);

  const op = OPERATIONS[operation];

  const buildPreview = (text: string, opId: OperationId) => {
    // An immediate rebuild supersedes any debounced one still pending.
    if (previewTimer.current) {
      clearTimeout(previewTimer.current);
      previewTimer.current = null;
    }
    const def = OPERATIONS[opId];
    setParseError(null);
    setParseNote(null);
    setRan(false);
    setRunTenant(null);
    setMessage(null);
    if (!text.trim()) {
      setRows([]);
      return;
    }
    const { rows: parsed, problem, note } = readBulkInput(text, def);
    if (problem || parsed.length === 0) {
      setRows([]);
      setParseError(problem ?? "No data rows found.");
      return;
    }
    if (parsed.length > MAX_ROWS) {
      setRows([]);
      setParseError(
        `Too many rows (${parsed.length.toLocaleString()}). The limit is ${MAX_ROWS} per run: split the file and run it in parts.`
      );
      return;
    }
    setParseNote(note ?? null);
    const repeats = duplicateRows(parsed, def);
    setRows(
      parsed.map((cells, index) => {
        const error =
          rowProblem(cells, def) ??
          (repeats.has(index) ? "same as an earlier row" : null);
        return {
          index,
          cells,
          status: error ? ("invalid" as const) : ("pending" as const),
          ...(error ? { error } : {}),
        };
      })
    );
  };

  // Typing in the textarea re-parses and re-validates the whole input; on a
  // large paste (up to 1 MB / 500 rows) doing that on every keystroke made
  // typing stutter. Debounce it briefly — file picks and operation changes
  // still rebuild immediately.
  const schedulePreview = (text: string, opId: OperationId) => {
    if (previewTimer.current) clearTimeout(previewTimer.current);
    previewTimer.current = setTimeout(() => {
      previewTimer.current = null;
      buildPreview(text, opId);
    }, 150);
  };

  const onPickFile = async (file: File | null) => {
    if (!file) return;
    if (file.size > MAX_FILE_BYTES) {
      setParseError(
        `The file is ${(file.size / (1024 * 1024)).toFixed(1)} MB. The limit is 1 MB, far more than ${MAX_ROWS} rows need.`
      );
      return;
    }
    const text = await file.text();
    setCsvText(text);
    buildPreview(text, operation);
  };

  const changeOperation = (v: OperationId | null) => {
    // Switching operations rebuilds `rows`, but an active run keeps writing
    // per-row statuses into it by index — the old run's results would land on
    // the new operation's rows. Freeze the selector until the run finishes.
    if (running) return;
    if (!v || !(v in OPERATIONS)) return;
    setOperation(v);
    // Re-validate the existing input against the new operation's rules.
    buildPreview(csvText, v);
  };

  const validCount = rows.filter((r) => r.status === "pending").length;
  const invalidCount = rows.filter((r) => r.status === "invalid").length;
  const successCount = rows.filter((r) => r.status === "success").length;
  const errorCount = rows.filter((r) => r.status === "error").length;
  const unknownCount = rows.filter((r) => r.status === "unknown").length;
  const notRunCount = rows.filter((r) => r.status === "pending").length;

  const run = async () => {
    // Not before the tenant list has loaded: a run with no tenant pinned
    // goes to whichever tenant the server has active.
    const pinProblem = tenantPinProblem(tenantId);
    if (pinProblem) {
      setConfirmOpen(false);
      setMessage({ type: "error", text: pinProblem });
      return;
    }

    setConfirmOpen(false);
    runningRef.current = true;
    setRunning(true);
    setRunTenant(tenant?.name ?? null);
    setStopping(false);
    setMessage(null);
    cancelRef.current = false;
    const ac = new AbortController();
    abortRef.current = ac;
    // Snapshot what this run operates on: the rows, the operation, and the
    // tenant. Edits or switches mid-run must not retarget in-flight work.
    const pinnedTenantId = tenantId;
    const def = op;
    const snapshot = rows;

    try {
      for (let i = 0; i < snapshot.length; i++) {
        const row = snapshot[i];
        if (row.status !== "pending") continue;
        if (cancelRef.current) break;

        setRows((prev) =>
          prev.map((r, idx) => (idx === i ? { ...r, status: "running" } : r))
        );
        let status: RowStatus = "error";
        let error: string | undefined;
        // Set when the rows after this one would only run into the same thing.
        let stop: string | null = null;
        try {
          const res = await tfetch(
            def.endpoint,
            {
              method: def.method,
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(def.toBody(row.cells)),
              signal: ac.signal,
            },
            pinnedTenantId
          );
          const result = await res.json();
          if (res.status === 401) {
            // Turned away at the gate: the row did not run.
            status = "pending";
            stop = SIGNED_OUT;
          } else if (result.success) {
            const nothing = def.nothingDone?.(result.data ?? {}) ?? null;
            status = nothing ? "error" : "success";
            if (nothing) error = nothing;
          } else {
            error = result.error || `The server answered ${res.status}`;
            if (result.retry) stop = `${sentence(error as string)} Google can't be used just now.`;
          }
        } catch {
          // No answer. The server may well have finished the row, so it is
          // neither "failed" nor "pending": it may have been done.
          status = "unknown";
          error =
            "No answer came back for this row: it may or may not have been done. Check before running it again.";
          stop = "The connection to Open Admin's server was lost.";
        }
        setRows((prev) =>
          prev.map((r, idx) =>
            idx === i ? { ...r, status, ...(error ? { error } : {}) } : r
          )
        );
        if (ac.signal.aborted) break;
        if (stop) {
          setMessage({
            type: "error",
            text: `${stop} The run was stopped, and the rows after this one have not run. Press Run to go on with them.`,
          });
          break;
        }
      }
      setRan(true);
    } finally {
      runningRef.current = false;
      setRunning(false);
      setStopping(false);
    }
  };

  // Stop after the row in flight. Aborting its request would not stop the
  // server — an account being suspended still gets suspended — and the row
  // would then claim it never ran.
  const cancelRun = () => {
    cancelRef.current = true;
    setStopping(true);
  };

  const exportResults = () => {
    const header = [...op.columns.map((c) => c.split(" ")[0]), "status", "error"];
    const lines = rows.map((r) =>
      [...op.columns.map((_, ci) => r.cells[ci] ?? ""), r.status, r.error ?? ""]
        .map((c) => `"${csvCell(String(c))}"`)
        .join(",")
    );
    downloadCsv(
      `bulk-${operation}-${new Date().toISOString().slice(0, 10)}.csv`,
      [header.map((c) => `"${csvCell(c)}"`).join(","), ...lines].join("\n")
    );
  };

  // One indicator per row. An invalid row has its badge, so no icon as well.
  const statusIcon = (s: RowStatus) => {
    switch (s) {
      case "success":
        return <CheckCircle2 className="size-4 shrink-0 text-success" />;
      case "error":
        return <XCircle className="size-4 shrink-0 text-danger" />;
      case "invalid":
        return <span aria-hidden className="size-4 shrink-0" />;
      case "unknown":
        return <AlertTriangle className="size-4 shrink-0 text-warning" />;
      case "running":
        return <Loader2 className="size-4 shrink-0 animate-spin text-info" />;
      default:
        return <Circle className="size-4 shrink-0 text-muted-foreground/40" />;
    }
  };

  return (
    <>
      <PageHeader
        title="Bulk Operations"
        description="Run one operation across many users from a CSV: every row is checked before anything runs and gets its own result."
      />

      <PageBody>
        <FeedbackAlert message={message} />

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Layers />
              Operation and input
            </CardTitle>
            <CardDescription>
              Each row is checked again as it runs and recorded in the audit log
              on its own.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="max-w-md space-y-2">
              <Label>Operation</Label>
              <Select
                value={operation}
                onValueChange={changeOperation}
                items={OPERATION_LABELS}
              >
                <SelectTrigger
                  className="w-full"
                  aria-label="Bulk operation"
                  disabled={running}
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {(
                    Object.entries(OPERATIONS) as [OperationId, OperationDef][]
                  ).map(([id, def]) => (
                    <SelectItem key={id} value={id}>
                      {def.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className="text-xs text-muted-foreground">
                Columns: <code>{op.columns.join(", ")}</code>. {op.hint}
              </p>
            </div>

            <div className="space-y-2">
              <Label htmlFor="csv-input">CSV rows</Label>
              <Textarea
                id="csv-input"
                rows={6}
                placeholder={`${op.columns.map((c) => c.split(" ")[0]).join(",")}\n${op.example}`}
                value={csvText}
                onChange={(e) => {
                  setCsvText(e.target.value);
                  schedulePreview(e.target.value, operation);
                }}
                disabled={running}
                className="font-mono text-xs"
              />
              <div className="flex flex-wrap items-center gap-2">
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".csv,text/csv"
                  className="hidden"
                  onChange={(e) => {
                    void onPickFile(e.target.files?.[0] ?? null);
                    e.target.value = "";
                  }}
                />
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => fileInputRef.current?.click()}
                  disabled={running}
                >
                  <Upload />
                  Upload CSV file
                </Button>
                <p className="text-xs text-muted-foreground">
                  Up to {MAX_ROWS} rows per run. A first row may name the
                  columns, in any order.
                </p>
              </div>
            </div>

            <FeedbackAlert
              message={parseError ? { type: "error", text: parseError } : null}
            />
            {parseNote && <p className="text-xs text-muted-foreground">{parseNote}</p>}
          </CardContent>
        </Card>

        {rows.length > 0 && (
          <Card>
            <CardHeader>
              <CardTitle>Preview & Run</CardTitle>
              <CardDescription>
                {ran || running
                  ? `${ran && notRunCount > 0 ? "Stopped early. " : ""}${successCount} succeeded · ${errorCount} failed${
                      unknownCount > 0 ? ` · ${unknownCount} outcome unknown` : ""
                    }${notRunCount > 0 && ran ? ` · ${notRunCount} not run` : ""} · ${invalidCount} skipped (invalid)`
                  : `${validCount} row${validCount === 1 ? "" : "s"} ready to run · ${invalidCount} invalid (will be skipped)`}
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              {runTenant && tenant && tenant.name !== runTenant && (
                <Alert variant="warning" data-testid="bulk-other-tenant">
                  <AlertTriangle />
                  <AlertDescription>
                    {running
                      ? `You have since switched to ${tenant.name}. This run carries on in ${runTenant}.`
                      : `This run was in ${runTenant}, and you have since switched to ${tenant.name}. To run rows there, paste them again.`}
                  </AlertDescription>
                </Alert>
              )}
              <div className="flex flex-wrap gap-2">
                <Button
                  onClick={() => {
                    setMessage(null);
                    setConfirmOpen(true);
                  }}
                  disabled={
                    validCount === 0 || running || (!!runTenant && !!tenant && tenant.name !== runTenant)
                  }
                >
                  {running ? <Loader2 className="animate-spin" /> : <Play />}
                  Run {validCount} row{validCount === 1 ? "" : "s"}
                </Button>
                {running && (
                  <Button variant="outline" onClick={cancelRun} disabled={stopping}>
                    <X />
                    {stopping ? "Stopping after this row…" : "Cancel"}
                  </Button>
                )}
                {(ran || errorCount > 0) && (
                  <Button variant="outline" onClick={exportResults}>
                    <Download />
                    Export CSV
                  </Button>
                )}
              </div>

              <div className="space-y-1.5">
                {rows.map((r) => (
                  <div
                    key={r.index}
                    className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border bg-muted/30 px-3 py-2"
                  >
                    {statusIcon(r.status)}
                    <span className="w-8 shrink-0 text-xs text-muted-foreground">
                      {r.index + 1}
                    </span>
                    <span
                      className="truncate font-mono text-sm"
                      title={r.cells.join(", ")}
                    >
                      {r.cells.join(", ")}
                    </span>
                    {r.status === "invalid" && (
                      <Badge variant="destructive" className="ml-auto">
                        Invalid
                      </Badge>
                    )}
                    {r.error && (
                      // On its own line, in full: a cut-off reason is no reason.
                      <span className="basis-full pl-[3.25rem] text-xs text-danger break-words">
                        {r.error}
                      </span>
                    )}
                  </div>
                ))}
              </div>
            </CardContent>
          </Card>
        )}
      </PageBody>

      <ConfirmActionDialog
        open={confirmOpen}
        onOpenChange={(o) => !running && setConfirmOpen(o)}
        title="Run bulk operation"
        summary={`Run "${op.label}" across ${validCount} row${validCount === 1 ? "" : "s"}. Rows run one at a time; Cancel stops after the row in progress.`}
        tenant={
          tenant ? { name: tenant.name, adminEmail: tenant.adminEmail } : null
        }
        severity="high"
        confirmPhrase={confirmPhraseFor(op, validCount)}
        confirmLabel="Start run"
        busy={running}
        changes={[
          { label: "Operation", after: op.label },
          {
            label: "Rows to run",
            after: String(validCount),
            emphasis: true,
          },
          { label: "Rows skipped (invalid)", after: String(invalidCount) },
        ]}
        warnings={op.warning}
        onConfirm={run}
      />
    </>
  );
}
