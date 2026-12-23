"use client";

import { memo, useCallback, useEffect, useRef, useState } from "react";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { MoreInfo } from "@/components/more-info";
import {
  AlertTriangle,
  ChevronRight,
  Download,
  FolderTree,
  Loader2,
  PlayCircle,
  X,
  XCircle,
} from "lucide-react";
import { downloadCsv, type CsvRow } from "@/lib/csv-download";
import { askForStep, Others, sentence } from "@/lib/job-request";
import { cn } from "@/lib/utils";
import { tfetch, tenantPinProblem } from "@/lib/tenant-client";
import { useLeaveGuard } from "@/lib/use-leave-guard";
import { useLiveList } from "@/lib/use-live-list";
import { googleLink } from "@/lib/google-links";

/**
 * Shared drives, for the Sharing Audit.
 *
 * The per-user audit on this page looks at files people own. A file in a
 * shared drive is owned by the drive, so that audit never sees it. This
 * section scans every shared drive instead: who outside the organisation is a
 * member of the drive, and which files inside are shared outside on top of
 * that. Read-only; it keeps its own state so the rest of the page is untouched.
 */

interface ExternalPermission {
  type: "anyone" | "domain" | "audience" | "user" | "group";
  role: string;
  target: string;
  allowFileDiscovery?: boolean | null;
}

interface ExternalFile {
  id: string;
  name: string;
  webViewLink: string | null;
  mimeType: string;
  external: ExternalPermission[];
}

interface DriveSummary {
  id: string;
  name: string;
  externalMembers: ExternalPermission[];
  memberCount: number;
  scanCandidates: string[];
  error: string | null;
}

interface UnreadFile {
  id: string;
  name: string;
  error: string;
}

interface DriveResult extends DriveSummary {
  /** null while waiting or scanning. */
  files: ExternalFile[] | null;
  scannedFiles: number;
  /** Who the files were read as. */
  scannedAs: string | null;
  /** Why the files could not be scanned, when they could not. */
  filesError: string | null;
  /** Files whose sharing could not be read: not checked, so not clean. */
  unreadable: UnreadFile[];
  unreadableCount: number;
  /** Permissions Google names no address or domain for. */
  unidentified: number;
  /** The scan ended before this drive was finished, or reached. */
  notFinished: boolean;
  /**
   * Where reading its files got to, for going on later. Drive's page tokens
   * belong to whoever was issued them.
   */
  resume: { token: string; as: string } | null;
  state: "waiting" | "scanning" | "done";
}

interface FilesPage {
  user: string;
  scannedFiles: number;
  files: ExternalFile[];
  nextPageToken: string | null;
  unreadable?: UnreadFile[];
  unreadableCount?: number;
  unidentifiedPermissions?: number;
}

/** Drives with nothing outside shown before the rest are folded away. */
const CLEAN_ROWS_SHOWN = 50;

function isCleanDrive(d: DriveResult): boolean {
  return (
    d.state === "done" &&
    d.externalMembers.length === 0 &&
    (d.files?.length ?? 0) === 0 &&
    !d.error &&
    !d.filesError &&
    d.unreadableCount === 0 &&
    !d.notFinished
  );
}

function notFullyRead(d: DriveResult): boolean {
  return Boolean(d.error || d.filesError) || d.unreadableCount > 0 || d.notFinished;
}

function permissionLabel(p: ExternalPermission): string {
  if (p.type === "anyone") {
    return p.allowFileDiscovery ? "Anyone (public, indexable)" : "Anyone with the link";
  }
  if (p.type === "domain") return `Everyone at ${p.target}`;
  if (p.type === "audience") return "One of your target audiences (check its members in the Admin console)";
  return p.target;
}

/** What an export of these results does not cover, as lines for its top. */
function incompleteNotes(drives: DriveResult[], stopped: Stopped, allListed: boolean): string[] {
  const notes: string[] = [];
  if (stopped) {
    notes.push(
      `The scan ${stopped === "cancelled" ? "was cancelled" : "stopped early"}, so it covers only part of the tenant's shared drives${
        allListed ? "" : ", and not all of them are listed"
      }.`
    );
  }
  const unread = drives.filter(notFullyRead).length;
  if (unread > 0) notes.push(`${plural(unread, "drive")} could not be fully read (listed below).`);
  const unidentified = drives.reduce((n, d) => n + d.unidentified, 0);
  if (unidentified > 0) notes.push(unidentifiedNote(unidentified));
  return notes;
}

function unidentifiedNote(n: number): string {
  return `${plural(n, "permission")} ${n === 1 ? "has" : "have"} no address or domain Google would show (often a deleted account), so ${n === 1 ? "it was" : "they were"} not counted as inside or outside.`;
}

type Stopped = "cancelled" | "failed" | null;

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n.toLocaleString()} ${n === 1 ? one : many}`;
}

function csvRows(drives: DriveResult[], incomplete: string[] = []): CsvRow[] {
  const rows: CsvRow[] = [
    ["shared_drive", "kind", "file", "file_id", "link", "shared_with", "type", "role"],
  ];
  // First, so a file passed on later can't be read as a full picture.
  for (const note of incomplete) rows.push(["INCOMPLETE", "", note, "", "", "", "", ""]);
  for (const d of drives) {
    if (d.error || d.filesError || d.notFinished) {
      rows.push([
        d.name,
        "drive not fully read",
        "",
        d.id,
        "",
        d.error || d.filesError || "The scan stopped before this drive was finished",
        "",
        "",
      ]);
    }
    for (const u of d.unreadable) {
      rows.push([d.name, "file not read", u.name, u.id, "", u.error, "", ""]);
    }
    for (const m of d.externalMembers) {
      rows.push([d.name, "drive member", "", d.id, "", permissionLabel(m), m.type, m.role]);
    }
    for (const f of d.files ?? []) {
      for (const p of f.external) {
        rows.push([
          d.name,
          "file",
          f.name,
          f.id,
          googleLink(f.webViewLink) ?? "",
          permissionLabel(p),
          p.type,
          p.role,
        ]);
      }
    }
  }
  return rows;
}

export function SharedDrivesAudit({ tenantId }: { tenantId: string | null }) {
  // The scan writes into the list as answers come in, and the page shows it a
  // few times a second.
  const { items: drives, reset, patch, flush, current } = useLiveList<DriveResult>();
  // How far the listing of the drives themselves has got.
  const listing = useRef<{ token: string | null; complete: boolean }>({
    token: null,
    complete: false,
  });
  const [scanning, setScanning] = useState(false);
  const [done, setDone] = useState(false);
  const [stopped, setStopped] = useState<Stopped>(null);
  /** What the scan is waiting for before it tries again. */
  const [waiting, setWaiting] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);

  // One tenant's drives must never be shown as another's.
  useEffect(() => {
    abortRef.current?.abort();
    // A new list, so a scan still winding down has nowhere to write.
    reset([]);
    setScanning(false);
    setDone(false);
    setStopped(null);
    setWaiting(null);
    setError(null);
    setOpen(null);
  }, [tenantId, reset]);

  useEffect(() => () => abortRef.current?.abort(), []);

  useLeaveGuard(
    scanning
      ? "The shared drives are still being scanned. Leave this page and the scan stops, and what it found so far is lost?"
      : null
  );

  /** Scan every shared drive, or with `rest` those an earlier scan left. */
  const run = async (rest: boolean) => {
    // Not before the tenant list has loaded: a run with no tenant pinned
    // goes to whichever tenant the server has active.
    const pinProblem = tenantPinProblem(tenantId);
    if (pinProblem) {
      setError(pinProblem);
      return;
    }

    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;
    const pinned = tenantId;
    const others = new Others();
    const ask = <T,>(url: string, askOther?: (nth: number) => Promise<Response> | null) =>
      askForStep<T>(() => tfetch(url, { signal: ac.signal }, pinned), {
        signal: ac.signal,
        others: askOther && others,
        askOther,
        onWait: (note) => {
          if (abortRef.current === ac) setWaiting(note);
        },
      });

    if (!rest) {
      reset([]);
      listing.current = { token: null, complete: false };
      setDone(false);
      setOpen(null);
    }
    const list = current();
    setError(null);
    setStopped(null);
    setScanning(true);
    // Why the scan can't go on, when it can't.
    let halted: string | null = null;

    const filesUrl = (d: DriveResult, from: DriveResult["resume"]) => {
      const qs = new URLSearchParams({
        driveId: d.id,
        as: from ? from.as : d.scanCandidates.join(","),
      });
      if (from) qs.set("pageToken", from.token);
      return `/api/admin/sharing-audit/shared-drives/files?${qs.toString()}`;
    };
    /** The files of another drive: one that was read, or whose turn it would be. */
    const askForOther = (i: number, nth: number) => {
      const readable = list.filter((d, j) => j !== i && d.scanCandidates.length > 0 && !d.filesError);
      const read = readable.filter((d) => d.scannedAs !== null);
      const from = read.length > 0 ? read : readable;
      if (from.length === 0) return null;
      return tfetch(filesUrl(from[nth % from.length], null), { signal: ac.signal }, pinned);
    };

    /** Read one drive's files, on from where an earlier scan got to. */
    const scanDrive = async (i: number) => {
      const d = list[i];
      if (d.scanCandidates.length === 0) {
        patch(list, i, (x) => ({
          ...x,
          state: "done",
          notFinished: false,
          files: [],
          filesError: x.error
            ? "The drive's members could not be read, so there was no one to read its files as."
            : "None of this drive's members is an individual in your organisation, so there is no one to read its files as.",
        }));
        return;
      }
      patch(list, i, (x) => ({ ...x, state: "scanning", notFinished: false }));
      let from = d.resume;
      for (;;) {
        const reply = await ask<FilesPage>(filesUrl(d, from), (nth) => askForOther(i, nth));
        if (!reply.ok) {
          if (reply.stop) halted = sentence(reply.error);
          else patch(list, i, (x) => ({ ...x, state: "done", files: x.files ?? [], filesError: reply.error }));
          return;
        }
        const page = reply.data;
        const next = page.nextPageToken ? { token: page.nextPageToken, as: page.user } : null;
        patch(list, i, (x) => ({
          ...x,
          state: next ? "scanning" : "done",
          resume: next,
          files: [...(x.files ?? []), ...page.files],
          scannedFiles: x.scannedFiles + page.scannedFiles,
          scannedAs: page.user,
          unreadable: [...x.unreadable, ...(page.unreadable ?? [])].slice(0, 50),
          unreadableCount: x.unreadableCount + (page.unreadableCount ?? 0),
          unidentified: x.unidentified + (page.unidentifiedPermissions ?? 0),
        }));
        if (!next) return;
        from = next;
      }
    };

    try {
      // 1. Every shared drive and its members.
      while (!listing.current.complete && halted === null) {
        const qs = new URLSearchParams();
        if (listing.current.token) qs.set("pageToken", listing.current.token);
        const reply = await ask<{ drives: DriveSummary[]; nextPageToken: string | null }>(
          `/api/admin/sharing-audit/shared-drives?${qs.toString()}`
        );
        if (!reply.ok) {
          halted = `The shared drives could not ${list.length > 0 ? "all " : ""}be listed. ${sentence(reply.error)}`;
          break;
        }
        for (const d of reply.data.drives) {
          list.push({
            ...d,
            files: null,
            scannedFiles: 0,
            scannedAs: null,
            filesError: null,
            unreadable: [],
            unreadableCount: 0,
            unidentified: 0,
            notFinished: false,
            resume: null,
            state: "waiting",
          });
        }
        listing.current = {
          token: reply.data.nextPageToken,
          complete: !reply.data.nextPageToken,
        };
        flush();
      }

      // 2. Each drive's files, one drive at a time.
      for (let i = 0; i < list.length && halted === null; i++) {
        if (list[i].state !== "done" || list[i].notFinished) await scanDrive(i);
      }
    } catch {
      // Cancelled, or the tenant changed: nothing else ends up here.
    }

    // The tenant changed, or another scan has started: not ours to finish.
    if (current() !== list || abortRef.current !== ac) return;
    // Every drive not finished says so, rather than look as if it still were
    // being read.
    list.forEach((d, i) => {
      if (d.state !== "done") list[i] = { ...d, state: "done", notFinished: true };
    });
    flush();
    setWaiting(null);
    setError(halted);
    setStopped(ac.signal.aborted ? "cancelled" : halted !== null ? "failed" : null);
    // Nothing listed and nothing cancelled is an error, not a scan.
    setDone(halted === null || list.length > 0);
    setScanning(false);
  };

  const cancel = () => abortRef.current?.abort();

  const finished = drives.filter((d) => d.state === "done" && !d.notFinished).length;
  const filesScanned = drives.reduce((n, d) => n + d.scannedFiles, 0);
  const externalMembers = drives.reduce((n, d) => n + d.externalMembers.length, 0);
  const externalFiles = drives.reduce((n, d) => n + (d.files?.length ?? 0), 0);
  const unread = drives.filter(notFullyRead).length;
  const unidentified = drives.reduce((n, d) => n + d.unidentified, 0);
  const cleanCount = drives.filter(isCleanDrive).length;
  const [showClean, setShowClean] = useState(false);
  const toggleOpen = useCallback(
    (id: string) => setOpen((cur) => (cur === id ? null : id)),
    []
  );
  const flagged = drives.filter(
    (d) => d.externalMembers.length > 0 || (d.files?.length ?? 0) > 0
  );
  const started = scanning || done || drives.length > 0;

  const summary = () => {
    const state = scanning
      ? "Scanning…"
      : stopped === "cancelled"
        ? "Cancelled: results cover only part of the tenant."
        : stopped === "failed"
          ? "Stopped early: results cover only part of the tenant."
          : done
            ? "Complete."
            : "";
    return `${state} ${finished.toLocaleString()} of ${plural(drives.length, "shared drive")} · ${plural(filesScanned, "file")} checked`.trim();
  };

  return (
    <>
      <Card data-testid="shared-drives-card">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <FolderTree />
            Audit shared drives
          </CardTitle>
          <CardDescription className="space-y-2">
            <p>
              Checks every shared drive for members from outside the
              organisation, and for files shared outside on top of that.
              Read-only.
            </p>
            <MoreInfo>
              <p>
                The audits above look at files people own. Files in a shared
                drive belong to the drive, so they are checked here.
              </p>
              <p>
                To change what it finds, use the drive&apos;s Manage members
                and each file&apos;s Share dialog in Google Drive.
              </p>
            </MoreInfo>
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex flex-wrap items-center gap-2">
            {scanning ? (
              <Button variant="outline" onClick={cancel}>
                <X />
                Cancel
              </Button>
            ) : (
              <>
                {stopped && done && (
                  <Button onClick={() => void run(true)}>
                    <PlayCircle />
                    Scan the rest
                  </Button>
                )}
                <Button
                  variant={stopped && done ? "outline" : "default"}
                  onClick={() => void run(false)}
                >
                  <PlayCircle />
                  {started ? "Scan again" : "Scan shared drives"}
                </Button>
              </>
            )}
            <Button
              variant="outline"
              disabled={scanning || externalMembers + externalFiles + unread === 0}
              onClick={() =>
                downloadCsv(
                  `shared-drives-external-sharing-${new Date().toISOString().slice(0, 10)}.csv`,
                  csvRows(
                    drives,
                    incompleteNotes(drives, stopped, listing.current.complete)
                  )
                )
              }
            >
              <Download />
              Export CSV
            </Button>
          </div>
          {error && (
            <Alert variant="destructive">
              <XCircle />
              <AlertDescription className="break-words">{error}</AlertDescription>
            </Alert>
          )}
          {started && (
            <div
              className="flex items-center gap-2 text-sm text-muted-foreground"
              role="status"
              data-testid="shared-drives-status"
            >
              {scanning && <Loader2 className="size-4 animate-spin" />}
              <span>{summary()}</span>
            </div>
          )}
          {scanning && waiting && (
            <p className="text-xs text-warning-fg" role="status">
              {waiting}
            </p>
          )}
          {done && !scanning && drives.length === 0 && !error && (
            <p className="text-sm text-muted-foreground">
              {stopped === "cancelled"
                ? "Cancelled before any shared drive was listed."
                : "This tenant has no shared drives."}
            </p>
          )}
        </CardContent>
      </Card>

      {started && drives.length > 0 && (
        <Card data-testid="shared-drives-results">
          <CardHeader>
            <CardTitle>Shared drive results</CardTitle>
            <CardDescription>
              {plural(flagged.length, "drive")} with something shared outside:{" "}
              {plural(externalMembers, "outside member")} and{" "}
              {plural(externalFiles, "file")} shared outside.
              {unread > 0
                ? ` ${plural(unread, "drive")} could not be fully read, so these results don't cover ${unread === 1 ? "it" : "them"}.`
                : ""}
              {unidentified > 0 ? ` ${unidentifiedNote(unidentified)}` : ""}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            {drives.map((d) =>
              !showClean && cleanCount > CLEAN_ROWS_SHOWN && isCleanDrive(d) ? null : (
                <DriveRow key={d.id} d={d} isOpen={open === d.id} onToggle={toggleOpen} />
              )
            )}
            {cleanCount > CLEAN_ROWS_SHOWN && (
              <Button
                variant="outline"
                size="sm"
                className="w-full"
                onClick={() => setShowClean((v) => !v)}
              >
                {showClean
                  ? "Hide the drives with nothing outside"
                  : `Show the ${cleanCount.toLocaleString()} drives with nothing outside`}
              </Button>
            )}
          </CardContent>
        </Card>
      )}
    </>
  );
}

/**
 * One drive's row. Memoised: a scan updates one drive at a time, and with
 * thousands of drives re-drawing every row on every page blocked the page.
 */
const DriveRow = memo(function DriveRow({
  d,
  isOpen,
  onToggle,
}: {
  d: DriveResult;
  isOpen: boolean;
  onToggle: (id: string) => void;
}) {
  const fileCount = d.files?.length ?? 0;
  const clean = isCleanDrive(d);
  return (
    <div className="rounded-lg border bg-muted/30">
      <button
        type="button"
        aria-expanded={isOpen}
        onClick={() => onToggle(d.id)}
        className="flex w-full items-start justify-between gap-3 p-3 text-left"
      >
        <div className="min-w-0 space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <p className="text-sm font-medium break-all">{d.name}</p>
            {d.externalMembers.length > 0 && (
              <Badge variant="destructive">
                {plural(d.externalMembers.length, "outside member")}
              </Badge>
            )}
            {fileCount > 0 && (
              <Badge variant="warning">{plural(fileCount, "file")} shared outside</Badge>
            )}
            {clean && <Badge variant="success">nothing outside</Badge>}
            {notFullyRead(d) && (
              <Badge variant="outline">
                <AlertTriangle />
                {d.notFinished && !d.error && !d.filesError && d.unreadableCount === 0
                  ? "not finished"
                  : "not fully read"}
              </Badge>
            )}
          </div>
          <p className="text-xs text-muted-foreground">
            {d.state === "waiting"
              ? "Waiting…"
              : d.state === "scanning"
                ? `Scanning… ${plural(d.scannedFiles, "file")} so far`
                : d.notFinished && d.scannedFiles === 0
                  ? "Not scanned"
                  : `${plural(d.memberCount, "member")} · ${plural(d.scannedFiles, "file")} checked${
                      d.scannedAs ? ` as ${d.scannedAs}` : ""
                    }${d.unreadableCount > 0 ? ` · ${plural(d.unreadableCount, "file")} not read` : ""}${
                      d.unidentified > 0 ? ` · ${plural(d.unidentified, "permission")} with no address` : ""
                    }`}
          </p>
        </div>
        <span className="flex shrink-0 items-center text-muted-foreground">
          {d.state === "scanning" ? (
            <Loader2 className="size-4 animate-spin" />
          ) : (
            <ChevronRight
              aria-hidden
              className={cn("size-4 transition-transform", isOpen && "rotate-90")}
            />
          )}
        </span>
      </button>
      {isOpen && (
        <div className="space-y-3 border-t px-3 py-3 text-xs">
          {d.error && (
            <p className="text-warning-fg break-words">
              The drive&apos;s members could not be read: {d.error}
            </p>
          )}
          {d.filesError && (
            <p className="text-warning-fg break-words">
              {d.scannedFiles > 0
                ? "Not all of its files were checked."
                : "Its files were not checked."}{" "}
              {d.filesError}
            </p>
          )}
          {d.notFinished && (
            <p className="text-warning-fg break-words">
              The scan ended before this drive was finished, so what is shown
              covers only part of it.
            </p>
          )}
          {d.unreadableCount > 0 && (
            <div>
              <p className="font-medium text-warning-fg">
                {plural(d.unreadableCount, "file")} whose sharing could not be read
                {d.unreadableCount > d.unreadable.length
                  ? ` (the first ${d.unreadable.length} listed)`
                  : ""}
              </p>
              <ul className="text-muted-foreground">
                {d.unreadable.map((u) => (
                  <li key={u.id} className="break-all">
                    {u.name} ({u.error})
                  </li>
                ))}
              </ul>
            </div>
          )}
          <div>
            <p className="font-medium">Members outside your organisation</p>
            {d.externalMembers.length === 0 ? (
              <p className="text-muted-foreground">None</p>
            ) : (
              <ul className="text-muted-foreground">
                {d.externalMembers.map((m, i) => (
                  <li key={`${m.type}|${m.target}|${i}`} className="break-all">
                    {permissionLabel(m)} <span className="text-foreground">({m.role})</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
          <div>
            <p className="font-medium">Files shared outside, beyond the members</p>
            {fileCount === 0 ? (
              <p className="text-muted-foreground">
                {d.state === "done" && !d.filesError && !d.notFinished && d.unreadableCount === 0
                  ? "None"
                  : d.state === "done" && !d.filesError
                    ? "None among the files that were read"
                    : "Not known"}
              </p>
            ) : (
              <ul className="space-y-1.5">
                {(d.files ?? []).map((f) => {
                  const link = googleLink(f.webViewLink);
                  return (
                    <li key={f.id}>
                      {link ? (
                        <a
                          href={link}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="font-medium underline underline-offset-2 break-all"
                        >
                          {f.name}
                        </a>
                      ) : (
                        <span className="font-medium break-all">{f.name}</span>
                      )}
                      <span className="block text-muted-foreground break-all">
                        {f.external.map((p) => `${permissionLabel(p)} (${p.role})`).join(" · ")}
                      </span>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </div>
      )}
    </div>
  );
});
