"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { downloadCsv } from "@/lib/csv-download";
import { askForStep, Others, sentence, type JobReply } from "@/lib/job-request";
import { useLeaveGuard } from "@/lib/use-leave-guard";
import { useLiveList } from "@/lib/use-live-list";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Textarea } from "@/components/ui/textarea";
import { PageBody, PageHeader } from "@/components/page-header";
import { MoreInfo } from "@/components/more-info";
import { FeedbackAlert, type Feedback } from "@/components/feedback-alert";
import { ConfirmActionDialog } from "@/components/confirm-action-dialog";
import {
  AlertTriangle,
  Download,
  Eye,
  Loader2,
  Play,
  Signature,
  Users,
  X,
} from "lucide-react";
import { tfetch, useCurrentTenant, tenantPinProblem } from "@/lib/tenant-client";
import { isValidEmail } from "@/lib/validate-email";
import {
  DEFAULT_SIGNATURE_TEMPLATE,
  SIGNATURE_FIELDS,
  SIGNATURE_TEMPLATE_MAX,
  signatureToText,
  templateProblem,
  type RenderedSignature,
  type SignaturePart,
  type SignatureProfile,
} from "@/lib/signatures";
import type { DirectoryAccount } from "@/lib/security-check";

interface Preview {
  profile: SignatureProfile;
  rendered: RenderedSignature;
  current: string;
  /** The address both are for: the one they send from by default. */
  address: string;
}

type RowStatus = "pending" | "running" | "changed" | "unchanged" | "error" | "unknown";

interface Row {
  user: string;
  status: RowStatus;
  error?: string;
  /** The signature that was there before, as HTML. Kept so it can be exported. */
  previous?: string;
  /** The address the signature is on, when that is known. */
  address?: string;
}

/** A signature as it was before this page first replaced it. */
interface Original {
  user: string;
  address: string;
  /** As HTML. */
  signature: string;
  tenant: string;
}

const UNKNOWN_OUTCOME =
  "No answer came back while this mailbox was being changed, so it may or may not have the new signature.";
/** Runs in a row, for one mailbox, whose answer never came: as many are remembered. */
const OPEN_RUNS_KEPT = 8;

/** The most mailboxes one run takes. A run can be cancelled part-way. */
const MAX_RECIPIENTS = 2000;

/**
 * Mailboxes changed at once. Each is one independent request, and Gmail's
 * limits are per mailbox; one at a time made a 2,000-mailbox run take over
 * half an hour.
 */
const RUN_CONCURRENCY = 4;

const JSON_POST = {
  method: "POST",
  headers: { "Content-Type": "application/json" },
} as const;

function parseRecipients(text: string): { users: string[]; bad: string[] } {
  const users = new Set<string>();
  const bad: string[] = [];
  for (const raw of text.split(/[\n,;]+/)) {
    const line = raw.trim().toLowerCase();
    if (!line) continue;
    if (!isValidEmail(line)) bad.push(raw.trim());
    else users.add(line);
  }
  return { users: [...users], bad };
}

/**
 * A rendered signature, drawn from its parts. Never from its HTML: the page
 * shows exactly what the rules produced without trusting any markup.
 */
function SignatureView({ lines }: { lines: SignaturePart[][] }) {
  if (lines.length === 0) {
    return <p className="text-sm text-muted-foreground">(empty)</p>;
  }
  return (
    <div className="text-sm leading-relaxed">
      {lines.map((line, i) => (
        <div key={i} className="min-h-5 break-words">
          {line.map((part, j) => (
            <span
              key={j}
              className={
                (part.bold ? "font-semibold " : "") +
                (part.href ? "text-primary underline underline-offset-2" : "")
              }
            >
              {part.text}
            </span>
          ))}
        </div>
      ))}
    </div>
  );
}

export default function Signatures() {
  const { tenant, id: tenantId } = useCurrentTenant();

  const [template, setTemplate] = useState(DEFAULT_SIGNATURE_TEMPLATE);
  const templateRef = useRef<HTMLTextAreaElement>(null);

  const [previewUser, setPreviewUser] = useState("");
  const [previewing, setPreviewing] = useState(false);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);

  const [recipientsText, setRecipientsText] = useState("");
  const [loadingEveryone, setLoadingEveryone] = useState(false);
  const [recipientsNote, setRecipientsNote] = useState<Feedback | null>(null);
  // One row per mailbox, written by the run's workers and shown a few times
  // a second (see useLiveList). Each mailbox used to copy and re-render the
  // whole list twice, which at 2,000 mailboxes outweighed the run itself.
  const { items: rows, reset: resetRows, patch: patchRow, flush: flushRows } = useLiveList<Row>();
  const [confirmOpen, setConfirmOpen] = useState(false);
  // Why a run could not start, shown in the dialog that asked for it.
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const [ran, setRan] = useState(false);
  // Cancel asked for: no new mailbox starts, the ones in flight finish.
  const [stopping, setStopping] = useState(false);
  const stopRef = useRef<AbortController | null>(null);
  const runningRef = useRef(false);
  /** The tenant the rows below belong to, which need not be the one chosen now. */
  const [runTenant, setRunTenant] = useState<{ id: string | null; name: string } | null>(null);
  // Why a run stopped by itself, and what a run in progress is waiting for.
  const [halted, setHalted] = useState<string | null>(null);
  const [waiting, setWaiting] = useState<string | null>(null);
  /**
   * Each person's signature from before this page first replaced it, across
   * every run since the page opened, whichever tenant it was for. The only
   * copy there is to put one back, so neither a second run nor a look at
   * another tenant may drop it.
   */
  const [originals, setOriginals] = useState<Record<string, Original>>({});
  /**
   * The run each mailbox was last sent a signature in without an answer, by
   * tenant and address. It is sent under the same name the next time: that is
   * how the server knows what the mailbox had before.
   */
  const openRuns = useRef(new Map<string, string[]>());
  /** Some of them have not been exported yet. */
  const [unsaved, setUnsaved] = useState(false);

  const tenantIdRef = useRef(tenantId);
  tenantIdRef.current = tenantId;
  /** Ends the reading of the directory when the tenant changes. */
  const listAbortRef = useRef<AbortController | null>(null);
  const previewSeq = useRef(0);

  // People, previews and results all belong to one tenant. The template is
  // only text, so it is kept across a switch. So is a run in progress: every
  // request it makes names its tenant, and so does what it shows.
  useEffect(() => {
    listAbortRef.current?.abort();
    previewSeq.current++;
    setPreview(null);
    setPreviewError(null);
    setPreviewing(false);
    setRecipientsText("");
    setRecipientsNote(null);
    setConfirmOpen(false);
    setDialogError(null);
    setLoadingEveryone(false);
    if (runningRef.current) return;
    resetRows([]);
    setRan(false);
    setHalted(null);
  }, [tenantId, resetRows]);

  // Leaving the page starts no further mailbox; the ones in flight finish.
  const stopRun = () => stopRef.current?.abort();
  useEffect(
    () => () => {
      stopRef.current?.abort();
      listAbortRef.current?.abort();
    },
    []
  );
  useLeaveGuard(
    running
      ? "Signatures are still being replaced. Leave this page and the run stops, and the signatures it has replaced so far are lost for good?"
      : unsaved
        ? "This page has the only copy of the signatures that were replaced. Leave without exporting them?"
        : null,
    stopRun
  );

  const problem = useMemo(() => templateProblem(template), [template]);
  const recipients = useMemo(() => parseRecipients(recipientsText), [recipientsText]);
  const recipientsProblem =
    recipients.bad.length > 0
      ? `Not an email address: ${recipients.bad.slice(0, 3).join(", ")}`
      : recipients.users.length > MAX_RECIPIENTS
        ? `${recipients.users.length.toLocaleString()} mailboxes is more than one run takes (${MAX_RECIPIENTS.toLocaleString()}). Apply in batches.`
        : null;

  // A preview shows one template; once the template changes it would show
  // something that will not be applied, so it goes (and one in flight is
  // dropped when it lands).
  function changeTemplate(next: string) {
    setTemplate(next);
    if (preview || previewing) {
      previewSeq.current++;
      setPreview(null);
      setPreviewing(false);
    }
  }

  function insertField(key: string) {
    const el = templateRef.current;
    const token = `{{${key}}}`;
    const start = el?.selectionStart ?? template.length;
    const end = el?.selectionEnd ?? template.length;
    changeTemplate(template.slice(0, start) + token + template.slice(end));
    // Put the cursor after what was inserted, once React has written it.
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(start + token.length, start + token.length);
    });
  }

  async function runPreview() {
    const user = previewUser.trim().toLowerCase();
    if (!isValidEmail(user)) {
      setPreviewError(`${user || "That"} isn't a valid email address.`);
      return;
    }
    const seq = ++previewSeq.current;
    const pinnedTenantId = tenantId;
    setPreviewing(true);
    setPreviewError(null);
    setPreview(null);
    try {
      const res = await tfetch(
        "/api/admin/signatures/preview",
        { ...JSON_POST, body: JSON.stringify({ user, template }) },
        pinnedTenantId
      );
      const result = await res.json();
      if (seq !== previewSeq.current || tenantIdRef.current !== pinnedTenantId) return;
      if (result.success) setPreview(result.data as Preview);
      else setPreviewError(result.error || "The preview could not be made.");
    } catch {
      if (seq === previewSeq.current) setPreviewError("Could not reach the server.");
    } finally {
      if (seq === previewSeq.current) setPreviewing(false);
    }
  }

  async function addEveryone() {
    const pinnedTenantId = tenantId;
    const ac = new AbortController();
    listAbortRef.current = ac;
    setLoadingEveryone(true);
    setRecipientsNote(null);
    try {
      const found: string[] = [];
      let skipped = 0;
      let pageToken: string | null = null;
      do {
        const query: string = pageToken ? `?pageToken=${encodeURIComponent(pageToken)}` : "";
        const reply: JobReply<{ accounts: DirectoryAccount[]; nextPageToken: string | null }> =
          await askForStep(
            () => tfetch(`/api/admin/accounts${query}`, { signal: ac.signal }, pinnedTenantId),
            {
              signal: ac.signal,
              onWait: (note) => setRecipientsNote(note ? { type: "info", text: note } : null),
            }
          );
        if (!reply.ok) {
          setRecipientsNote({
            type: "error",
            text: `The directory could not be read: ${sentence(reply.error)}`,
          });
          return;
        }
        for (const a of reply.data.accounts) {
          // Only accounts that have a mailbox Google will open.
          if (a.suspended || a.archived || !a.mailboxSetup) skipped++;
          else found.push(a.primaryEmail);
        }
        pageToken = reply.data.nextPageToken;
      } while (pageToken);
      setRecipientsText(found.join("\n"));
      resetRows([]);
      setRan(false);
      setRecipientsNote({
        type: "info",
        text: `Added ${found.length.toLocaleString()} ${found.length === 1 ? "mailbox" : "mailboxes"}.${
          skipped > 0
            ? ` Left out ${skipped.toLocaleString()} that ${skipped === 1 ? "is" : "are"} suspended, archived or without Gmail.`
            : ""
        }`,
      });
    } catch {
      // The tenant changed, and with it what this list would be for.
    } finally {
      if (listAbortRef.current === ac) setLoadingEveryone(false);
    }
  }

  async function run() {
    // Not before the tenant list has loaded: a run with no tenant pinned
    // goes to whichever tenant the server has active.
    const pinProblem = tenantPinProblem(tenantId);
    if (pinProblem) {
      setDialogError(pinProblem);
      return;
    }

    if (runningRef.current) return;
    runningRef.current = true;

    const pinnedTenantId = tenantId;
    const tenantName = tenant?.name ?? "";
    const pinnedTemplate = template;
    const users = recipients.users;
    // Names this run, so that a request sent again because its answer got
    // lost is recognised, and answered with the signature that was replaced.
    const runName = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    const stop = new AbortController();
    stopRef.current = stop;
    setStopping(false);
    setConfirmOpen(false);
    setRunning(true);
    setRan(false);
    setHalted(null);
    setRunTenant({ id: pinnedTenantId, name: tenantName });
    const runRows = resetRows(users.map((user): Row => ({ user, status: "pending" })));
    const set = (i: number, patch: Partial<Row>) =>
      patchRow(runRows, i, (r) => ({ ...r, ...patch }));

    let why: string | null = null;
    const waits = new Map<number, string>();
    // Only looking at another mailbox can be tried out. When a few in a row
    // can be looked at and not changed, it isn't about those.
    const others = new Others(3);
    const lookAtOther = (i: number, nth: number) => {
      if (users.length < 2) return null;
      const other = users[(i + 1 + (nth % (users.length - 1))) % users.length];
      return tfetch(
        "/api/admin/signatures/preview",
        { ...JSON_POST, body: JSON.stringify({ user: other, template: pinnedTemplate }) },
        pinnedTenantId
      );
    };
    const applyOne = async (i: number, worker: number) => {
      const user = users[i];
      const key = `${pinnedTenantId ?? ""}|${user}`;
      // The runs before this one that may have changed this mailbox, with no
      // answer to say what was there before them. Oldest first.
      const earlier = openRuns.current.get(key) ?? [];
      openRuns.current.set(key, [...earlier, runName].slice(-OPEN_RUNS_KEPT));
      set(i, { status: "running" });
      let reply: JobReply<{ changed: boolean; previous?: string; original?: string; address?: string }>;
      try {
        reply = await askForStep(
          () =>
            tfetch(
              "/api/admin/signatures",
              {
                ...JSON_POST,
                body: JSON.stringify({
                  user,
                  template: pinnedTemplate,
                  confirm: user,
                  run: runName,
                  ...(earlier.length > 0 ? { earlier } : {}),
                }),
              },
              pinnedTenantId
            ),
          {
            signal: stop.signal,
            keepAnswer: true,
            others,
            askOther: (nth) => lookAtOther(i, nth),
            onWait: (note) => {
              if (note === null) waits.delete(worker);
              else waits.set(worker, note);
              setWaiting(waits.values().next().value ?? null);
            },
          }
        );
      } catch {
        // Cancelled while waiting to ask again: the last request was sent,
        // and what became of it is not known.
        set(i, { status: "unknown", error: UNKNOWN_OUTCOME });
        return;
      }
      if (reply.ok) {
        openRuns.current.delete(key);
        const previous = reply.data.previous ?? "";
        const address = reply.data.address ?? user;
        set(i, { status: reply.data.changed ? "changed" : "unchanged", previous, address });
        // What the earlier run found, when it was that one that changed it.
        const first = reply.data.original ?? (reply.data.changed ? previous : undefined);
        if (first !== undefined) {
          const original = { user, address, signature: first, tenant: tenantName };
          // The first signature seen for this person is the one to keep.
          setOriginals((prev) => (key in prev ? prev : { ...prev, [key]: original }));
          setUnsaved(true);
        }
        return;
      }
      if (reply.givenUp) {
        set(i, { status: "unknown", error: `${UNKNOWN_OUTCOME} ${sentence(reply.error)}` });
        return;
      }
      if (reply.stop === null) {
        // Refused: this run changed nothing here, and leaves nothing open.
        if (earlier.length > 0) openRuns.current.set(key, earlier);
        else openRuns.current.delete(key);
        set(i, { status: "error", error: reply.error });
        return;
      }
      // No point in starting on another mailbox. A session that has ended is
      // refused at the door, so that one was not touched.
      why ??= sentence(reply.error);
      set(
        i,
        reply.stop === "signed-out"
          ? { status: "pending" }
          : { status: "unknown", error: UNKNOWN_OUTCOME }
      );
      stop.abort();
    };

    try {
      let next = 0;
      const worker = async (_: unknown, w: number) => {
        // Between mailboxes only: Cancel lets the ones in flight finish, so
        // what each row says is what happened.
        while (next < users.length && !stop.signal.aborted) await applyOne(next++, w);
      };
      await Promise.all(
        Array.from({ length: Math.min(RUN_CONCURRENCY, users.length) }, worker)
      );
      setRan(true);
      setHalted(why);
    } finally {
      // The last few outcomes, together with the run ending.
      flushRows();
      runningRef.current = false;
      setWaiting(null);
      setRunning(false);
      setStopping(false);
    }
  }

  function cancelRun() {
    stopRun();
    setStopping(true);
  }

  function exportResults() {
    const label = (s: RowStatus) =>
      s === "changed"
        ? "replaced"
        : s === "unchanged"
          ? "already had it"
          : s === "error"
            ? "failed"
            : s === "unknown"
              ? "outcome unknown"
              : "not run";
    const key = (user: string) => `${runTenant?.id ?? ""}|${user}`;
    const inRun = new Set(rows.map((r) => key(r.user)));
    downloadCsv(`signatures-${new Date().toISOString().slice(0, 10)}.csv`, [
      [
        "user",
        "result",
        "error",
        "signature_before_open_admin",
        "signature_before_this_run",
        "address",
        "tenant",
      ],
      ...rows.map((r) => [
        r.user,
        label(r.status),
        r.error,
        originals[key(r.user)]?.signature,
        r.previous,
        r.address,
        runTenant?.name,
      ]),
      // Replaced by an earlier run on this page, and not part of this one:
      // still the only copy of what they had.
      ...Object.entries(originals)
        .filter(([k]) => !inRun.has(k))
        .map(([, o]) => [
          o.user,
          "replaced in an earlier run",
          "",
          o.signature,
          "",
          o.address,
          o.tenant,
        ]),
    ]);
    setUnsaved(false);
  }

  // Counted once per change to the rows, not once per status per render.
  const counts = useMemo(() => {
    const by: Partial<Record<RowStatus, number>> = {};
    for (const r of rows) by[r.status] = (by[r.status] ?? 0) + 1;
    return by;
  }, [rows]);
  const count = (s: RowStatus) => counts[s] ?? 0;
  const n = recipients.users.length;
  const canApply = !problem && !recipientsProblem && n > 0 && !running && !loadingEveryone;

  // The export is offered once there is something to export: a row that ran,
  // or a signature an earlier run replaced.
  const canExport =
    (rows.some((r) => r.status !== "pending") || Object.keys(originals).length > 0) &&
    !running;

  const statusBadge = (s: RowStatus) => {
    switch (s) {
      case "changed":
        return <Badge variant="success">Replaced</Badge>;
      case "unchanged":
        return <Badge variant="secondary">Already had it</Badge>;
      case "error":
        return <Badge variant="destructive">Failed</Badge>;
      case "unknown":
        return <Badge variant="warning">Outcome unknown</Badge>;
      case "running":
        return (
          <Badge variant="info">
            <Loader2 className="animate-spin" />
            Working…
          </Badge>
        );
      default:
        return <Badge variant="outline">{running ? "Waiting" : "Not run"}</Badge>;
    }
  };

  return (
    <>
      <PageHeader
        title="Email Signatures"
        description="Give everyone the same signature, filled in with each person's own name, job title and phone number."
      />

      <PageBody>
        <div className="grid gap-6 lg:grid-cols-2">
          <Card data-testid="signature-template-card">
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <Signature />
                Template
              </CardTitle>
              <CardDescription>
                A field in double braces is replaced with each person&apos;s
                own details.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              <Textarea
                id="signature-template"
                ref={templateRef}
                rows={7}
                value={template}
                maxLength={SIGNATURE_TEMPLATE_MAX}
                onChange={(e) => changeTemplate(e.target.value)}
                disabled={running}
                className="font-mono text-xs"
                spellCheck={false}
                aria-label="Signature template"
                aria-invalid={!!problem}
              />
              <div className="flex flex-wrap gap-1.5">
                {SIGNATURE_FIELDS.map((f) => (
                  <Button
                    key={f.key}
                    variant="outline"
                    size="xs"
                    disabled={running}
                    onClick={() => insertField(f.key)}
                    title={`Insert {{${f.key}}}`}
                  >
                    + {f.label}
                  </Button>
                ))}
              </div>
              {problem && (
                <div data-testid="signature-template-problem">
                  <FeedbackAlert message={{ type: "error", text: problem }} />
                </div>
              )}
              <MoreInfo label="Formatting help">
                <p>
                  A line is left out for anyone who has nothing for it, so a
                  person with no phone number gets no empty line.
                </p>
                <p>
                  Put <code className="font-mono">**</code> either side of text
                  to make it bold. Web and email addresses become links.
                </p>
                <p>
                  Job title, department and work phone come from each
                  person&apos;s directory profile in the Admin console. A home
                  number, or a mobile not marked as a work one, is never used.
                </p>
              </MoreInfo>
            </CardContent>
          </Card>

          <Card data-testid="signature-preview-card">
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <Eye />
                Try it on one person
              </CardTitle>
              <CardDescription>
                Shows what they would get, without changing anything.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="flex gap-2">
                <Input
                  id="previewUser"
                  value={previewUser}
                  onChange={(e) => setPreviewUser(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && !previewing && !problem && void runPreview()}
                  placeholder="jane@yourdomain.com"
                  autoComplete="off"
                  spellCheck={false}
                  aria-label="Person to preview"
                />
                <Button
                  variant="secondary"
                  onClick={() => void runPreview()}
                  disabled={previewing || !!problem || !previewUser.trim()}
                >
                  {previewing ? <Loader2 className="animate-spin" /> : <Eye />}
                  Preview
                </Button>
              </div>
              <FeedbackAlert message={previewError ? { type: "error", text: previewError } : null} />
              {preview && (
                <div className="grid gap-3 sm:grid-cols-2" data-testid="signature-preview">
                  <div className="space-y-1.5">
                    <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                      New signature
                    </p>
                    <div className="rounded-lg border bg-background p-3" data-testid="signature-new">
                      <SignatureView lines={preview.rendered.lines} />
                    </div>
                    {preview.rendered.missing.length > 0 && (
                      <p className="text-xs text-muted-foreground" data-testid="signature-missing">
                        {`${preview.profile.email} has no ${preview.rendered.missing
                          .map((key) => SIGNATURE_FIELDS.find((f) => f.key === key)?.label.toLowerCase() ?? key)
                          .join(", ")} in the directory.`}
                      </p>
                    )}
                  </div>
                  <div className="space-y-1.5">
                    <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                      What they have now
                    </p>
                    <div
                      className="rounded-lg border bg-muted/30 p-3 text-sm whitespace-pre-wrap break-words"
                      data-testid="signature-current"
                    >
                      {signatureToText(preview.current) || (
                        <span className="text-muted-foreground">(no signature)</span>
                      )}
                    </div>
                    <p className="text-xs text-muted-foreground">
                      Shown as plain text, without its formatting or images.
                      {preview.address !== preview.profile.email &&
                        ` It is the one on ${preview.address}, which they send from by default.`}
                    </p>
                  </div>
                </div>
              )}
            </CardContent>
          </Card>
        </div>

        <Card data-testid="signature-apply-card">
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Users />
              Apply it
            </CardTitle>
            <CardDescription>
              Replaces the signature on the address each person normally sends
              from. They can change it themselves afterwards.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="signature-recipients">Mailboxes</Label>
              <Textarea
                id="signature-recipients"
                rows={5}
                value={recipientsText}
                onChange={(e) => {
                  setRecipientsText(e.target.value);
                  setRecipientsNote(null);
                }}
                disabled={running || loadingEveryone}
                placeholder={"jane@yourdomain.com\nsam@yourdomain.com"}
                className="max-h-64 font-mono text-xs"
                spellCheck={false}
                aria-invalid={!!recipientsProblem}
              />
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => void addEveryone()}
                  disabled={running || loadingEveryone}
                >
                  {loadingEveryone ? <Loader2 className="animate-spin" /> : <Users />}
                  Use everyone with a mailbox
                </Button>
                <p className="text-xs text-muted-foreground">One address per line.</p>
              </div>
              <FeedbackAlert message={recipientsNote} />
              {recipientsProblem && (
                <div data-testid="signature-recipients-problem">
                  <FeedbackAlert message={{ type: "error", text: recipientsProblem }} />
                </div>
              )}
            </div>

            <div className="flex flex-wrap gap-2">
              <Button
                onClick={() => {
                  setDialogError(null);
                  setConfirmOpen(true);
                }}
                disabled={!canApply}
              >
                {running ? <Loader2 className="animate-spin" /> : <Play />}
                {`Review & apply to ${n.toLocaleString()} ${n === 1 ? "mailbox" : "mailboxes"}`}
              </Button>
              {running && (
                <Button variant="outline" onClick={cancelRun} disabled={stopping}>
                  <X />
                  {stopping ? "Stopping after the mailboxes in progress…" : "Cancel"}
                </Button>
              )}
              {canExport && (
                <Button variant="outline" onClick={exportResults}>
                  <Download />
                  Export results CSV
                </Button>
              )}
            </div>
            {canExport && Object.keys(originals).length > 0 && (
              <p className="flex items-start gap-1.5 text-xs text-muted-foreground">
                <AlertTriangle aria-hidden className="mt-px size-3.5 shrink-0 text-warning" />
                The export holds the only copy of the signatures that were
                replaced. {unsaved ? "It is lost when you leave this page." : "Keep the file."}
              </p>
            )}

            {running && waiting && (
              <p className="text-xs text-warning-fg" role="status">
                {waiting}
              </p>
            )}
            {halted && !running && (
              <FeedbackAlert
                message={{
                  type: "error",
                  text: `The run stopped. ${halted} To go on, apply it again: a mailbox that has the new signature is left as it is.`,
                }}
              />
            )}
            {rows.length > 0 && (
              <div className="space-y-2" data-testid="signature-results">
                <p role="status" className="text-sm text-muted-foreground" data-testid="signature-status">
                  {running
                    ? `Working${runTenant && runTenant.id !== tenantId ? ` in ${runTenant.name}` : ""}… ${(rows.length - count("pending") - count("running")).toLocaleString()} of ${rows.length.toLocaleString()}`
                    : ran
                      ? `${count("pending") > 0 ? "Stopped early" : "Done"}${
                          runTenant && runTenant.id !== tenantId ? ` (in ${runTenant.name})` : ""
                        }. ${count("changed")} replaced · ${count("unchanged")} already had it · ${count("error")} failed${
                          count("unknown") > 0 ? ` · ${count("unknown")} outcome unknown` : ""
                        }${count("pending") > 0 ? ` · ${count("pending")} not run` : ""}`
                      : ""}
                </p>
                <div className="space-y-1.5">
                  {rows.map((r) => (
                    <div
                      key={r.user}
                      className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border bg-muted/30 px-3 py-2"
                    >
                      <span className="min-w-0 flex-1 text-sm break-all">
                        {r.user}
                        {r.address && r.address !== r.user && (
                          <span className="text-muted-foreground"> on {r.address}</span>
                        )}
                      </span>
                      {statusBadge(r.status)}
                      {r.error && (
                        <span className="basis-full text-xs text-danger-fg break-words">
                          {r.error}
                        </span>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </CardContent>
        </Card>
      </PageBody>

      <ConfirmActionDialog
        open={confirmOpen}
        onOpenChange={(open) => !running && setConfirmOpen(open)}
        title="Replace these signatures"
        summary={`Set the signature of ${n.toLocaleString()} ${n === 1 ? "mailbox" : "mailboxes"} from the template, a few at a time. Cancel stops it after the mailboxes in progress.`}
        tenant={tenant ? { name: tenant.name, adminEmail: tenant.adminEmail } : null}
        severity="high"
        confirmPhrase={`APPLY ${n}`}
        confirmLabel={dialogError ? "Try again" : "Replace signatures"}
        busy={running}
        error={dialogError}
        onConfirm={run}
        changes={[
          { label: "Mailboxes", after: n.toLocaleString(), emphasis: true },
          {
            label: "Signature",
            before: "Whatever each person has now",
            after: "The template, filled in from their directory profile",
          },
        ]}
        warnings={
          <p>
            Each person&apos;s own signature is overwritten, including any logo
            or formatting they added. The results keep what was there, so
            export them before leaving this page if you might want one back.
          </p>
        }
      />
    </>
  );
}
