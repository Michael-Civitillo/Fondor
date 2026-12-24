"use client";

import { memo, useEffect, useMemo, useRef, useState } from "react";
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Button } from "@/components/ui/button";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Checkbox } from "@/components/ui/checkbox";
import { PageBody, PageHeader } from "@/components/page-header";
import { EmptyState } from "@/components/empty-state";
import { MoreInfo } from "@/components/more-info";
import { FeedbackAlert } from "@/components/feedback-alert";
import {
  Search,
  Loader2,
  ExternalLink,
  Globe2,
  User,
  Users,
  Mail,
  AlertTriangle,
  Download,
  PlayCircle,
  ShieldOff,
  ChevronDown,
  ChevronRight,
  X,
} from "lucide-react";
import { downloadCsv, type CsvRow } from "@/lib/csv-download";
import { cn } from "@/lib/utils";
import { tfetch, useCurrentTenant, tenantPinProblem } from "@/lib/tenant-client";
import { useLeaveGuard } from "@/lib/use-leave-guard";
import { useLiveList } from "@/lib/use-live-list";
import { googleLink } from "@/lib/google-links";
import { askForStep, Others, sentence, type JobReply } from "@/lib/job-request";
import { SharedDrivesAudit } from "./shared-drives";
import { ConfirmActionDialog } from "@/components/confirm-action-dialog";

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
  ownedByMe: boolean;
  externalCount: number;
  external: ExternalPermission[];
}

interface UnreadFile {
  id: string;
  name: string;
  error: string;
}

interface AuditResult {
  user: string;
  scannedFiles: number;
  truncated: boolean;
  nextPageToken?: string | null;
  files: ExternalFile[];
  /** Files whose sharing could not be read in full: not checked, not clean. */
  unreadable?: UnreadFile[];
  unreadableCount?: number;
  /** Permissions with no address or domain to judge by. */
  unidentifiedPermissions?: number;
}

/** How many unread files a result keeps by name, across pages. */
const UNREAD_KEEP = 50;

/** Users with nothing found shown before the rest are folded away. */
const CLEAN_ROWS_SHOWN = 50;

/**
 * Users still queued (or cancelled before their turn) listed by name. The rest
 * are counted in one line: a large tenant starts with every user queued, and a
 * card for each of them made the page slower than the scan.
 */
const QUEUED_ROWS_SHOWN = 20;

/** User cards on screen at once, and how many more each "show more" adds. */
const USER_CARDS_STEP = 200;

/** Flagged files listed under one user before the rest are asked for. */
const FILE_ROWS_STEP = 100;

/** How often a tenant-wide scan's progress is put on screen. */
const PROGRESS_FLUSH_MS = 200;

/** Scanned, with nothing flagged and nothing left unread or cut short. */
function isCleanOutcome(p: PerUserOutcome): boolean {
  return (
    p.status === "done" &&
    (p.files?.length ?? 0) === 0 &&
    (p.unreadableCount ?? 0) === 0 &&
    !p.truncated
  );
}

/** Every count the tenant-wide header shows, in one pass over the results. */
function summariseOutcomes(perUser: PerUserOutcome[]) {
  let done = 0;
  let errored = 0;
  let flaggedFiles = 0;
  let flaggedUsers = 0;
  let truncatedUsers = 0;
  let unreadFiles = 0;
  let unidentified = 0;
  let notScanned = 0;
  let clean = 0;
  for (const p of perUser) {
    const files = p.files?.length ?? 0;
    if (p.status === "done") done++;
    else if (p.status === "error") errored++;
    else notScanned++;
    flaggedFiles += files;
    if (files > 0) flaggedUsers++;
    if (p.truncated) truncatedUsers++;
    unreadFiles += p.unreadableCount ?? 0;
    unidentified += p.unidentifiedPermissions ?? 0;
    if (isCleanOutcome(p)) clean++;
  }
  return {
    done,
    errored,
    notScanned,
    flaggedFiles,
    flaggedUsers,
    truncatedUsers,
    unreadFiles,
    unidentified,
    clean,
  };
}

interface UserListItem {
  primaryEmail: string;
  fullName: string;
  isAdmin: boolean;
  suspended: boolean;
  orgUnitPath: string;
}

/** Which accounts a tenant-wide scan is for. */
interface ScanScope {
  who: "active" | "everyone" | "suspended";
  /** Accounts the tenant has and this scan leaves out. */
  leftOut: number;
}

/** What a scan did not set out to cover, for its header and its export. */
function scopeNote({ who, leftOut }: ScanScope): string | null {
  if (who === "suspended") {
    return `Suspended users only: ${plural(leftOut, "other user")} left out.`;
  }
  return leftOut > 0 ? `${plural(leftOut, "suspended user")} left out.` : null;
}

interface PerUserOutcome {
  user: string;
  status: "pending" | "running" | "done" | "error" | "skipped";
  scannedFiles?: number;
  truncated?: boolean;
  files?: ExternalFile[];
  unreadable?: UnreadFile[];
  unreadableCount?: number;
  unidentifiedPermissions?: number;
  error?: string;
}

interface RevokeFileOutcome {
  fileId: string;
  fileName?: string;
  removed: number;
  removedAsAdmin?: number;
  errors: Array<{ permissionId: string; target: string; message: string }>;
  notFound?: boolean;
  permissionsSeen?: number;
  permissionsTargeted?: number;
  /** Cancelled part-way through this file: it may still be shared. */
  stoppedEarly?: true;
}

interface RevokeBatchResult {
  user: string;
  results: RevokeFileOutcome[];
}

type PermissionType = ExternalPermission["type"];

interface RevokeTarget {
  /** Email of the file owner — the user we'll impersonate to delete perms. */
  user: string;
  /** Files we plan to strip external permissions from. */
  files: ExternalFile[];
  /** Where to apply the optimistic removal once it succeeds. */
  scope: { kind: "single" } | { kind: "tenant"; userIndex: number };
  /**
   * Snapshot of which permission categories to revoke when this action runs.
   * Captured at dialog-open time so toggling the filter mid-confirm doesn't
   * change the in-flight operation.
   */
  categories: PermissionType[];
}

type CategoryKey = "anyone" | "domain" | "users" | "audience";

const CATEGORY_LABELS: Record<CategoryKey, string> = {
  anyone: "Link and public sharing",
  domain: "External domains",
  users: "External users and groups",
  audience: "Your own target audiences",
};

/** Map UI checkbox state to the API category list (users covers user+group). */
function categoriesFromFilter(
  filter: Record<CategoryKey, boolean>
): PermissionType[] {
  const out: PermissionType[] = [];
  if (filter.anyone) out.push("anyone");
  if (filter.domain) out.push("domain");
  if (filter.users) out.push("user", "group");
  if (filter.audience) out.push("audience");
  return out;
}

/** A file matches the active filter when at least one of its externals matches. */
function fileMatchesFilter(
  file: ExternalFile,
  active: Set<PermissionType>
): boolean {
  return file.external.some((p) => active.has(p.type));
}

/** Per-batch cap on the server — mirrored here so we can chunk client-side. */
const REVOKE_BATCH_SIZE = 200;

function permissionIcon(type: ExternalPermission["type"]) {
  switch (type) {
    case "anyone":
    case "domain":
      return <Globe2 />;
    case "audience":
    case "group":
      return <Users />;
    default:
      return <Mail />;
  }
}

/** What the icon on a permission stands for, as its tooltip. */
const PERMISSION_KIND: Record<ExternalPermission["type"], string> = {
  anyone: "Anyone",
  domain: "A whole domain",
  audience: "A target audience of your organisation. Who is in it, and whether anybody outside is, shows in the Admin console",
  group: "A group",
  user: "One person",
};

/** The same words as the shared drives section below uses. */
function permissionLabel(p: ExternalPermission): string {
  if (p.type === "anyone") {
    return p.allowFileDiscovery
      ? "Anyone (public, indexable)"
      : "Anyone with the link";
  }
  if (p.type === "domain") return `Everyone at ${p.target}`;
  if (p.type === "audience") return "One of your target audiences";
  return p.target;
}

/** What kind of file this is, in a word, from Drive's MIME type. */
function fileKind(mimeType: string): string {
  switch (mimeType) {
    case "application/vnd.google-apps.folder":
      return "Folder";
    case "application/vnd.google-apps.document":
      return "Doc";
    case "application/vnd.google-apps.spreadsheet":
      return "Sheet";
    case "application/vnd.google-apps.presentation":
      return "Slides";
    case "application/vnd.google-apps.form":
      return "Form";
    case "application/pdf":
      return "PDF";
  }
  if (mimeType.startsWith("image/")) return "Image";
  if (mimeType.startsWith("video/")) return "Video";
  return "File";
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n.toLocaleString()} ${n === 1 ? one : many}`;
}

/** Tooltip for the button that revokes on every file with a ticked kind of sharing. */
function revokeMatchingHint(user: string): string {
  return `Removes the ticked kinds of sharing from every file of ${user} that has them. A file that is also shared in another way stays on the list.`;
}

/**
 * Convert one or more per-user audit results into a flat CSV. We expand each
 * external permission into its own row and prefix with the file owner so the
 * tenant-wide export slots straight into a remediation spreadsheet.
 *
 * `pathsByUser` is keyed by the user the audit ran as, then by fileId.
 * Missing entries get an empty path cell so an export still works if
 * resolution failed for some files.
 */
function csvRows(
  results: AuditResult[],
  pathsByUser?: Record<string, Record<string, string>>,
  /** Why the results don't cover everything they look like they cover. */
  incomplete: string[] = []
): CsvRow[] {
  const header = [
    "owner",
    "path",
    "file_name",
    "file_id",
    "mime_type",
    "web_view_link",
    "share_type",
    "share_target",
    "role",
    "anyone_with_link_indexable",
  ];
  const rows: CsvRow[] = [header];
  // First, so a file passed on later can't be read as a full picture.
  for (const note of incomplete) {
    rows.push(["INCOMPLETE", "", note, "", "", "", "", "", "", ""]);
  }
  for (const r of results) {
    const paths = pathsByUser?.[r.user] ?? {};
    // Files whose sharing could not be read: listed, so their absence below
    // isn't taken for "not shared".
    for (const u of r.unreadable ?? []) {
      rows.push([r.user, paths[u.id] ?? "", u.name, u.id, "", "", "(not read)", u.error, "", ""]);
    }
    for (const f of r.files) {
      const path = paths[f.id] ?? "";
      for (const p of f.external) {
        rows.push([
          r.user,
          path,
          f.name,
          f.id,
          f.mimeType,
          f.webViewLink ?? "",
          p.type,
          p.target,
          p.role,
          p.type === "anyone" ? String(p.allowFileDiscovery ?? "") : "",
        ]);
      }
    }
  }
  return rows;
}

/** Permissions Google names no address or domain for. */
function unidentifiedNote(n: number): string {
  return `${plural(n, "permission")} ${n === 1 ? "has" : "have"} no address or domain Google would show (often a deleted account), so ${n === 1 ? "it was" : "they were"} not counted as inside or outside.`;
}

/** What an export of these results does not cover, as lines for its top. */
function incompleteNotes(results: AuditResult[], extra: string[] = []): string[] {
  const notes = [...extra];
  const capped = results.filter((r) => r.truncated).length;
  if (capped > 0) {
    notes.push(
      results.length === 1
        ? "The scan stopped before the end of this Drive: later files were not checked."
        : `${capped.toLocaleString()} users' scans stopped at the file cap: their later files were not checked.`
    );
  }
  const unread = results.reduce((n, r) => n + (r.unreadableCount ?? 0), 0);
  if (unread > 0) {
    const listed = results.reduce((n, r) => n + (r.unreadable?.length ?? 0), 0);
    notes.push(
      `${plural(unread, "file")} could not be read, so their sharing is not known (${
        listed < unread ? `the first ${listed.toLocaleString()} are` : "they are"
      } listed as "(not read)").`
    );
  }
  const unidentified = results.reduce((n, r) => n + (r.unidentifiedPermissions ?? 0), 0);
  if (unidentified > 0) notes.push(unidentifiedNote(unidentified));
  return notes;
}

const isFolder = (f: { mimeType: string }) => f.mimeType === "application/vnd.google-apps.folder";

const LOST_REVOKE =
  "No answer came back from the server, so some of these files may already have been un-shared. Trying again is safe: files that are done are left as they are.";

/** Server caps resolve-paths at 1,000 ids per request; chunk to match. */
const PATH_RESOLVE_CHUNK = 1000;

/**
 * Users worked on concurrently by the tenant-wide scan and by path
 * resolution. Impersonation — and Drive's quota — is per user, so a few users
 * in parallel cut wall time roughly this many-fold without competing for one
 * quota. Kept small so a 2,000-user tenant still reads as a steady walk.
 */
const USER_CONCURRENCY = 3;

/**
 * Ask the server to walk Drive's parent chain for every flagged file
 * across these audit results, a few users at a time (impersonation is
 * per user). Returns `{ [user]: { [fileId]: path } }`, and how many files
 * no answer came back for: the CSV still exports, and says how many paths it
 * is missing. An aborted signal stops the
 * walk early and returns what was resolved so far.
 */
async function fetchPathsForResults(
  results: AuditResult[],
  tenantId?: string | null,
  signal?: AbortSignal
): Promise<{ paths: Record<string, Record<string, string>>; failed: number }> {
  const out: Record<string, Record<string, string>> = {};
  let failed = 0;

  const resolveUser = async (r: AuditResult) => {
    if (r.files.length === 0) {
      out[r.user] = {};
      return;
    }
    // resolve-paths caps a batch at 1,000 file ids; a single user can exceed
    // that after chained audit pages. Chunk and merge so users with the most
    // flagged files still get their paths (previously the whole request 400'd
    // and their CSV path column came back empty). The catch sits per chunk so
    // one failed chunk costs only its own paths, not the ones already resolved.
    const ids = r.files.map((f) => f.id);
    const merged: Record<string, string> = {};
    for (let i = 0; i < ids.length; i += PATH_RESOLVE_CHUNK) {
      if (signal?.aborted) break;
      const chunk = ids.slice(i, i + PATH_RESOLVE_CHUNK);
      try {
        const res = await tfetch(
          "/api/admin/sharing-audit/resolve-paths",
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ user: r.user, fileIds: chunk }),
            signal,
          },
          tenantId
        );
        const data = await res.json();
        if (data?.success) {
          Object.assign(merged, (data.data?.paths as Record<string, string>) ?? {});
        } else {
          failed += chunk.length;
        }
      } catch {
        // Keep whatever already resolved for this user (an abort lands here too).
        failed += chunk.length;
      }
    }
    out[r.user] = merged;
  };

  let next = 0;
  const worker = async () => {
    while (next < results.length) {
      if (signal?.aborted) return;
      await resolveUser(results[next++]);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(USER_CONCURRENCY, results.length) }, worker)
  );
  return { paths: out, failed };
}

/** Unread files and odd permissions, added up across the pages of one scan. */
function unreadAccumulator(start?: AuditResult) {
  const list: UnreadFile[] = [...(start?.unreadable ?? [])];
  let count = start?.unreadableCount ?? 0;
  let unidentified = start?.unidentifiedPermissions ?? 0;
  return {
    add(page: AuditResult) {
      for (const u of page.unreadable ?? []) if (list.length < UNREAD_KEEP) list.push(u);
      count += page.unreadableCount ?? 0;
      unidentified += page.unidentifiedPermissions ?? 0;
    },
    snapshot(): Pick<AuditResult, "unreadable" | "unreadableCount" | "unidentifiedPermissions"> {
      return { unreadable: list.slice(), unreadableCount: count, unidentifiedPermissions: unidentified };
    },
  };
}

export default function SharingAudit() {
  const { tenant, id: tenantId } = useCurrentTenant();

  // Single-user state
  const [user, setUser] = useState("");
  const [singleLoading, setSingleLoading] = useState(false);
  const [singleResult, setSingleResult] = useState<AuditResult | null>(null);
  const [singleSelected, setSingleSelected] = useState<Set<string>>(
    () => new Set()
  );
  // Flagged files on screen for the single-user result; grows on request.
  const [singleFileLimit, setSingleFileLimit] = useState(FILE_ROWS_STEP);

  // Tenant-wide state
  const [tenantLoading, setTenantLoading] = useState(false);
  // The scan's results. Workers write them by index and the page shows them
  // a few times a second (see useLiveList): a scan of n users costs a few
  // copies of the list a second rather than 2n of them.
  const {
    items: perUser,
    reset: resetPerUser,
    patch: patchPerUser,
    flush: flushPerUser,
    current: livePerUser,
  } = useLiveList<PerUserOutcome>(PROGRESS_FLUSH_MS);
  const [tenantUserCount, setTenantUserCount] = useState<number | null>(null);
  // Said when a tenant-wide scan had nobody to scan.
  const [tenantNote, setTenantNote] = useState<string | null>(null);
  const [scanScope, setScanScope] = useState<ScanScope | null>(null);
  // The accounts behind the list, in its order: what a scan that stopped
  // part-way goes on with.
  const scanTargets = useRef<UserListItem[]>([]);
  // Why a tenant-wide scan stopped by itself, and what a scan in progress is
  // waiting for.
  const [halted, setHalted] = useState<string | null>(null);
  const [scanWait, setScanWait] = useState<string | null>(null);
  // Users with nothing found are folded away on a large tenant: thousands of
  // "0 flagged" rows made the page slow and the findings hard to see.
  const [showClean, setShowClean] = useState(false);
  // How many user cards are on screen; grows by USER_CARDS_STEP on request.
  const [cardLimit, setCardLimit] = useState(USER_CARDS_STEP);
  // Per-user-result selection map keyed by userIndex — kept sparse so a switch
  // back to a tenant-wide scan after a single audit doesn't leak old picks.
  const [tenantSelected, setTenantSelected] = useState<
    Record<number, Set<string>>
  >({});
  // userIndex set for collapsed users in the tenant-wide results list. A
  // collapsed user shows the summary row but hides the per-file list — much
  // easier to scroll a long tenant when one user has hundreds of flagged
  // files. Default state is expanded (empty set) to preserve the existing
  // out-of-the-box behaviour.
  const [collapsedUsers, setCollapsedUsers] = useState<Set<number>>(
    () => new Set()
  );
  // Ends the scan in progress on cancel, tenant switch, or unmount: the loop,
  // and the request in flight, which would otherwise keep running (and hitting
  // the API) invisibly.
  const scanAbortRef = useRef<AbortController | null>(null);
  // Same for the CSV export's path resolution, which can run for minutes on a
  // large tenant result.
  const exportAbortRef = useRef<AbortController | null>(null);
  useEffect(() => {
    return () => {
      scanAbortRef.current?.abort();
      exportAbortRef.current?.abort();
    };
  }, []);
  const [includeSuspended, setIncludeSuspended] = useState(false);

  const [error, setError] = useState<string | null>(null);

  // Revoke-flow state
  const [revokeTarget, setRevokeTarget] = useState<RevokeTarget | null>(null);
  const [revokeBusy, setRevokeBusy] = useState(false);
  // A revoke that failed before anything was changed is shown in the dialog
  // that started it, so it can be tried again from there.
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [revokeNotice, setRevokeNotice] = useState<{
    tone: "success" | "error";
    message: string;
  } | null>(null);

  // Results, selections, and resume tokens are tenant-scoped: revoking,
  // continuing, or exporting a tenant-A snapshot after switching to tenant B
  // would run against the wrong tenant. Cancel anything in flight and clear
  // the slate whenever the tenant changes.
  const prevTenantRef = useRef(tenantId);
  useEffect(() => {
    if (prevTenantRef.current === tenantId) return;
    prevTenantRef.current = tenantId;
    scanAbortRef.current?.abort();
    exportAbortRef.current?.abort();
    setSingleResult(null);
    setSingleSelected(new Set());
    // A new list, so a scan still winding down for the old tenant has
    // nowhere to write.
    resetPerUser([]);
    setTenantSelected({});
    setCollapsedUsers(new Set());
    setTenantUserCount(null);
    setTenantNote(null);
    setScanScope(null);
    setHalted(null);
    setRevokeTarget(null);
    setRevokeNotice(null);
    setError(null);
  }, [tenantId, resetPerUser]);

  // Which permission categories to strip on the next revoke. All on by default
  // because the most common workflow is a full lockdown; all but the
  // organisation's own target audiences, which are mostly colleagues.
  const [categoryFilter, setCategoryFilter] = useState<
    Record<CategoryKey, boolean>
  >({ anyone: true, domain: true, users: true, audience: false });

  const activeCategories = useMemo(
    () => new Set(categoriesFromFilter(categoryFilter)),
    [categoryFilter]
  );
  const noCategoriesSelected = activeCategories.size === 0;
  // Latest category filter, read by the memoized FileRow's revoke handler so a
  // filter change is honored even when the row itself isn't re-rendered.
  const categoryFilterRef = useRef(categoryFilter);
  categoryFilterRef.current = categoryFilter;

  // Stable ref carrying the latest handlers + filter into the memoized
  // per-user cards. The ref's identity never changes, so a card can skip
  // re-rendering while still calling the CURRENT handler when clicked —
  // without this, every per-user status update during a tenant-wide scan
  // re-rendered every user card (O(users²) work across the whole scan).
  const cardHandlersRef = useRef<TenantCardHandlers>({
    toggleTenant: () => {},
    setTenantAllForUser: () => {},
    toggleUserCollapsed: () => {},
    startRevoke: () => {},
    categoryFilter,
  });
  cardHandlersRef.current = {
    toggleTenant,
    setTenantAllForUser,
    toggleUserCollapsed,
    startRevoke,
    categoryFilter,
  };

  // Export-CSV state. Resolution can take many seconds for large audits so
  // we surface a "Preparing export…" indicator on the export button, with a
  // Cancel next to it that aborts the resolution (no file is produced then).
  const [exportBusy, setExportBusy] = useState(false);

  async function exportCsvWithPaths(
    results: AuditResult[],
    filename: string,
    extraNotes: string[] = []
  ) {
    if (results.length === 0) return;
    exportAbortRef.current?.abort();
    const ac = new AbortController();
    exportAbortRef.current = ac;
    setExportBusy(true);
    try {
      const { paths, failed } = await fetchPathsForResults(results, tenantId, ac.signal);
      // Cancelled, tenant switched, or page left: don't drop a half-resolved
      // file on the operator.
      if (ac.signal.aborted) return;
      const notes = incompleteNotes(results, extraNotes);
      if (failed > 0) {
        notes.push(`The folder of ${plural(failed, "file")} could not be looked up, so the path is blank.`);
      }
      downloadCsv(filename, csvRows(results, paths, notes));
    } finally {
      if (exportAbortRef.current === ac) setExportBusy(false);
    }
  }

  function exportSingleCsv(result: AuditResult) {
    return exportCsvWithPaths(
      [result],
      `external-sharing-${result.user}-${new Date().toISOString().slice(0, 10)}.csv`
    );
  }

  function exportTenantCsv(aggregated: AuditResult[]) {
    const notScanned = perUser.filter((p) => p.status !== "done").length;
    const scope = scanScope && scopeNote(scanScope);
    return exportCsvWithPaths(
      aggregated,
      `tenant-external-sharing-${scanScope?.who === "suspended" ? "suspended-users-" : ""}${new Date().toISOString().slice(0, 10)}.csv`,
      [
        ...(scope ? [scope] : []),
        ...(notScanned > 0
          ? [`${notScanned.toLocaleString()} of ${plural(perUser.length, "user")} were not scanned (cancelled, still queued, or failed).`]
          : []),
      ]
    );
  }

  const cancelExport = () => exportAbortRef.current?.abort();

  // -------------------------------------------------------------------------
  // Single-user audit
  // -------------------------------------------------------------------------

  // Belt: cap auto-pagination so a 1M-file Drive can't trap the operator
  // in a 20-minute scan. After this many pages we stop and surface the
  // remaining nextPageToken in the result so they can choose to continue.
  const SINGLE_USER_PAGE_CAP = 20; // up to 20,000 files

  /**
   * Walk one user's Drive, showing what is found as it comes in: from the
   * start, or on from where `from` stopped because it was cancelled, could
   * not reach the server, or got to the page cap.
   */
  const walkDrive = async (scanUser: string, from: AuditResult | null) => {
    setSingleLoading(true);
    setError(null);
    // Pin the tenant for the whole scan so a switch mid-walk can't redirect
    // later pages to a different tenant.
    const pinnedTenantId = tenantId;
    const ac = new AbortController();
    scanAbortRef.current = ac;
    try {
      let pageToken = from?.nextPageToken ?? undefined;
      let totalScanned = from?.scannedFiles ?? 0;
      const accumulated: ExternalFile[] = from?.files.slice() ?? [];
      const unread = unreadAccumulator(from ?? undefined);
      for (let pages = 0; pages < SINGLE_USER_PAGE_CAP; pages++) {
        const url =
          `/api/admin/sharing-audit?user=${encodeURIComponent(scanUser)}` +
          (pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : "");
        const reply = await askForStep<AuditResult>(
          () => tfetch(url, { signal: ac.signal }, pinnedTenantId),
          { signal: ac.signal, onWait: setScanWait }
        );
        if (!reply.ok) {
          setError(sentence(reply.error));
          return;
        }
        const page = reply.data;
        totalScanned += page.scannedFiles;
        accumulated.push(...page.files);
        unread.add(page);
        // Surface progress every page so the operator isn't staring at a
        // dead spinner during a long Drive walk.
        setSingleResult({
          user: page.user,
          scannedFiles: totalScanned,
          truncated: !!page.nextPageToken,
          nextPageToken: page.nextPageToken,
          files: accumulated.slice(),
          ...unread.snapshot(),
        });
        if (!page.nextPageToken) return;
        pageToken = page.nextPageToken;
      }
    } catch {
      // Cancelled, or the tenant changed: nothing else ends up here.
    } finally {
      setScanWait(null);
      setSingleLoading(false);
    }
  };

  const runSingle = async () => {
    if (!user.trim()) return;
    // Not before the tenant list has loaded: a run with no tenant pinned
    // goes to whichever tenant the server has active.
    const pinProblem = tenantPinProblem(tenantId);
    if (pinProblem) {
      setError(pinProblem);
      return;
    }
    setSingleResult(null);
    setSingleSelected(new Set());
    setSingleFileLimit(FILE_ROWS_STEP);
    setRevokeNotice(null);
    // Clear any prior tenant-wide scan state. The single-user results card only
    // renders when perUser is empty, so without this a single-user audit run
    // after a tenant-wide scan would appear to do nothing.
    resetPerUser([]);
    setTenantSelected({});
    setTenantUserCount(null);
    setTenantNote(null);
    await walkDrive(user, null);
  };

  const cancelScan = () => scanAbortRef.current?.abort();

  // Resume against the user the snapshot belongs to — NOT the live input
  // field, which the operator may have edited since the scan ran. Replaying
  // user A's page token against user B would scan the wrong Drive.
  const continueSingleScan = async () => {
    if (!singleResult?.nextPageToken || singleLoading) return;
    await walkDrive(singleResult.user, singleResult);
  };

  // -------------------------------------------------------------------------
  // Tenant-wide audit — client-orchestrated
  // -------------------------------------------------------------------------

  /**
   * Scan everyone on `list` who has not been scanned yet: the whole of a new
   * scan, or the rest of one that stopped.
   */
  const scanTheRest = async (
    list: PerUserOutcome[],
    ac: AbortController,
    pinnedTenantId: string | null
  ) => {
    const targets = scanTargets.current;
    const todo: number[] = [];
    // Those that got no answer the last time come last. They may get none
    // again, and a row of them must not keep the scan from everybody else.
    const again: number[] = [];
    list.forEach((p, i) => {
      const unanswered = p.status === "skipped" && p.error !== undefined;
      if (p.status === "skipped") list[i] = { ...p, status: "pending", error: undefined };
      if (list[i].status === "pending") (unanswered ? again : todo).push(i);
    });
    todo.push(...again);
    flushPerUser();

    // Outcomes are written into the live list by index, so completions from
    // the workers below can interleave without clobbering each other, and the
    // page re-renders on a timer, not per user.
    let next = 0;
    let stopped: string | null = null;
    let unanswered = 0;
    const waits = new Map<number, string>();
    const askFor = (i: number) =>
      tfetch(
        `/api/admin/sharing-audit?user=${encodeURIComponent(targets[i].primaryEmail)}`,
        { signal: ac.signal },
        pinnedTenantId
      );
    const others = new Others();
    /** Somebody else's Drive: the smallest one read so far, or whose turn it would be. */
    const askForOther = (i: number, nth: number) => {
      let smallest = -1;
      list.forEach((p, j) => {
        if (j === i || p.status !== "done") return;
        if (smallest < 0 || (p.scannedFiles ?? 0) < (list[smallest].scannedFiles ?? 0)) smallest = j;
      });
      if (smallest >= 0) return askFor(smallest);
      const untried = todo.filter((j) => j !== i);
      return untried.length > 0 ? askFor(untried[nth % untried.length]) : null;
    };
    const worker = async (_: unknown, w: number) => {
      while (next < todo.length && !ac.signal.aborted) {
        const i = todo[next++];
        const target = targets[i];
        patchPerUser(list, i, (p) => ({ ...p, status: "running" }));
        let reply: JobReply<AuditResult>;
        try {
          reply = await askForStep<AuditResult>(
            () => askFor(i),
            {
              signal: ac.signal,
              others,
              askOther: (nth) => askForOther(i, nth),
              onWait: (note) => {
                if (note === null) waits.delete(w);
                else waits.set(w, note);
                setScanWait(waits.values().next().value ?? null);
              },
            }
          );
        } catch {
          // Cancelled in the middle of this user.
          patchPerUser(list, i, (p) => ({ ...p, status: "skipped" }));
          return;
        }
        if (reply.ok) {
          const r = reply.data;
          patchPerUser(list, i, (p) => ({
            ...p,
            status: "done",
            scannedFiles: r.scannedFiles,
            truncated: r.truncated,
            files: r.files,
            unreadable: r.unreadable ?? [],
            unreadableCount: r.unreadableCount ?? 0,
            unidentifiedPermissions: r.unidentifiedPermissions ?? 0,
          }));
        } else if (reply.stop) {
          // Nobody else will do better: stop here, with the rest still to do.
          stopped ??= sentence(reply.error);
          patchPerUser(list, i, (p) => ({ ...p, status: "skipped" }));
          ac.abort();
          return;
        } else if (reply.givenUp) {
          // Never answered, while others were. That may pass: it is left
          // with those still to scan, and not put down as a failure.
          unanswered++;
          patchPerUser(list, i, (p) => ({
            ...p,
            status: "skipped",
            error: `no answer came for this user, though it did for others. ${sentence(reply.error)}`,
          }));
        } else {
          const { error } = reply;
          patchPerUser(list, i, (p) => ({
            ...p,
            status: "error",
            error:
              error +
              // Google may refuse to act as a suspended account at
              // all, which its error doesn't say.
              (target.suspended
                ? " (This account is suspended, and Google may not let Open Admin act as a suspended account.)"
                : ""),
          }));
        }
      }
    };
    // A small worker pool instead of one user at a time: each request can
    // take seconds (up to 1,000 files plus permission walks), so a large
    // tenant was thousands of serial round trips. Quotas are per
    // impersonated user, so the workers don't compete with each other.
    await Promise.all(
      Array.from({ length: Math.min(USER_CONCURRENCY, todo.length) }, worker)
    );
    if (livePerUser() !== list) return;
    for (const i of todo) {
      if (list[i].status === "pending") list[i] = { ...list[i], status: "skipped" };
    }
    setHalted(
      stopped
        ? `The scan stopped. ${stopped}`
        : unanswered > 0 && !ac.signal.aborted
          ? "Google gave no answer for some users, though it did for others."
          : null
    );
  };

  /** Around either kind of start: one scan at a time, and always tidied up. */
  const whileScanning = async (work: (ac: AbortController) => Promise<void>) => {
    setError(null);
    setHalted(null);
    setTenantLoading(true);
    const ac = new AbortController();
    scanAbortRef.current = ac;
    try {
      await work(ac);
    } catch {
      // Cancelled, or the tenant changed: nothing else ends up here.
    } finally {
      // Show the last few outcomes now rather than on the next timer tick.
      flushPerUser();
      setScanWait(null);
      setTenantLoading(false);
    }
  };

  const runTenantWide = async (mode: "all" | "suspended-only" = "all") => {
    const pinProblem = tenantPinProblem(tenantId);
    if (pinProblem) {
      setError(pinProblem);
      return;
    }
    setTenantNote(null);
    setScanScope(null);
    setSingleResult(null);
    setSingleSelected(new Set());
    resetPerUser([]);
    setTenantSelected({});
    setCollapsedUsers(new Set());
    setCardLimit(USER_CARDS_STEP);
    setTenantUserCount(null);
    setRevokeNotice(null);
    // Pin the tenant for the entire orchestrated scan so a mid-run switch
    // can't send later per-user audits to a different tenant.
    const pinnedTenantId = tenantId;
    await whileScanning(async (ac) => {
      const allUsers: UserListItem[] = [];
      let pageToken: string | undefined;
      do {
        const url =
          "/api/admin/users" + (pageToken ? `?pageToken=${encodeURIComponent(pageToken)}` : "");
        const reply = await askForStep<{ users: UserListItem[]; nextPageToken?: string | null }>(
          () => tfetch(url, { signal: ac.signal }, pinnedTenantId),
          { signal: ac.signal, onWait: setScanWait }
        );
        if (!reply.ok) {
          setError(`The list of users could not be read. ${sentence(reply.error)}`);
          return;
        }
        allUsers.push(...reply.data.users);
        pageToken = reply.data.nextPageToken ?? undefined;
      } while (pageToken);

      const targets = allUsers.filter((u) =>
        mode === "suspended-only" ? u.suspended : includeSuspended || !u.suspended
      );
      if (targets.length === 0) {
        // Without this the scan ended with nothing on screen at all.
        setTenantNote(
          mode === "suspended-only"
            ? "This tenant has no suspended users, so there was nobody to scan."
            : "No users matched, so there was nobody to scan."
        );
        return;
      }
      setScanScope({
        who:
          mode === "suspended-only" ? "suspended" : includeSuspended ? "everyone" : "active",
        leftOut: allUsers.length - targets.length,
      });
      scanTargets.current = targets;
      const seeded: PerUserOutcome[] = targets.map((u) => ({
        user: u.primaryEmail,
        status: "pending",
      }));
      resetPerUser(seeded);
      setTenantUserCount(targets.length);
      await scanTheRest(seeded, ac, pinnedTenantId);
    });
  };

  const continueTenantWide = () =>
    whileScanning((ac) => scanTheRest(livePerUser(), ac, tenantId));

  useLeaveGuard(
    revokeBusy
      ? "Sharing is still being removed. Leave this page and the rest stays shared?"
      : tenantLoading || singleLoading
        ? "The scan is still running. Leave this page and it stops, and what it found so far is lost?"
        : null
  );

  // -------------------------------------------------------------------------
  // Selection helpers
  // -------------------------------------------------------------------------

  function toggleSingle(fileId: string) {
    setSingleSelected((prev) => {
      const next = new Set(prev);
      if (next.has(fileId)) next.delete(fileId);
      else next.add(fileId);
      return next;
    });
  }

  function setSingleAll(files: ExternalFile[], on: boolean) {
    setSingleSelected(on ? new Set(files.map((f) => f.id)) : new Set());
  }

  function toggleTenant(userIndex: number, fileId: string) {
    setTenantSelected((prev) => {
      const cur = new Set(prev[userIndex] ?? []);
      if (cur.has(fileId)) cur.delete(fileId);
      else cur.add(fileId);
      return { ...prev, [userIndex]: cur };
    });
  }

  function toggleUserCollapsed(userIndex: number) {
    setCollapsedUsers((prev) => {
      const next = new Set(prev);
      if (next.has(userIndex)) next.delete(userIndex);
      else next.add(userIndex);
      return next;
    });
  }

  function collapseAllUsers() {
    const indices = new Set<number>();
    perUser.forEach((p, idx) => {
      if (p.status === "done" && (p.files?.length ?? 0) > 0) {
        indices.add(idx);
      }
    });
    setCollapsedUsers(indices);
  }

  function expandAllUsers() {
    setCollapsedUsers(new Set());
  }

  function setTenantAllForUser(
    userIndex: number,
    files: ExternalFile[],
    on: boolean
  ) {
    setTenantSelected((prev) => ({
      ...prev,
      [userIndex]: on ? new Set(files.map((f) => f.id)) : new Set(),
    }));
  }

  // -------------------------------------------------------------------------
  // Revoke flow
  // -------------------------------------------------------------------------

  function startRevoke(target: RevokeTarget) {
    setRevokeNotice(null);
    setDialogError(null);
    setRevokeTarget(target);
  }

  async function confirmRevoke() {
    if (!revokeTarget) return;
    setRevokeBusy(true);
    setDialogError(null);
    // Pin the tenant for the whole batched revoke so a switch between chunks
    // can't send later deletes to a different tenant.
    const pinnedTenantId = tenantId;
    try {
      // The server enforces a 200-file cap per request to bound Drive API
      // blast radius. Split larger targets into sequential chunks and merge
      // results before driving optimistic UI updates.
      // Folders first: what is inside one loses the sharing it got from it.
      const ordered = [...revokeTarget.files].sort(
        (a, b) => Number(isFolder(b)) - Number(isFolder(a))
      );
      const fileChunks: ExternalFile[][] = [];
      for (let i = 0; i < ordered.length; i += REVOKE_BATCH_SIZE) {
        fileChunks.push(ordered.slice(i, i + REVOKE_BATCH_SIZE));
      }

      const mergedResults: RevokeFileOutcome[] = [];
      let abortedAt: { index: number; reason: string; lost?: true } | null = null;

      for (let i = 0; i < fileChunks.length; i++) {
        try {
          const res = await tfetch(
            "/api/admin/sharing-audit/revoke",
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                user: revokeTarget.user,
                fileIds: fileChunks[i].map((f) => f.id),
                categories: revokeTarget.categories,
                // The route re-checks the dialog's typed phrase server-side for
                // any multi-file chunk; a single-file revoke ignores it.
                confirm: "REVOKE",
              }),
            },
            pinnedTenantId
          );
          const data = await res.json();
          if (!data.success) {
            abortedAt = {
              index: i,
              reason: data.error || "The sharing could not be removed.",
            };
            break;
          }
          const batch: RevokeBatchResult = data.data;
          mergedResults.push(...batch.results);
        } catch {
          // Sent, and no answer: a dropped connection, or something on the
          // way that gave up waiting. The server may have done all of it.
          abortedAt = { index: i, reason: LOST_REVOKE, lost: true };
          break;
        }
      }

      // Nothing was done, or nobody knows: the dialog stays open and says
      // why, and its button tries the same thing again. What is not known is
      // also said on the page, where it still stands after Cancel.
      if (abortedAt && mergedResults.length === 0) {
        setDialogError(abortedAt.reason);
        if (abortedAt.lost) setRevokeNotice({ tone: "error", message: `${LOST_REVOKE} Scan again to see what is still shared.` });
        return;
      }

      const totalRemoved = mergedResults.reduce(
        (sum, r) => sum + r.removed,
        0
      );
      const filesCleaned = mergedResults.filter(
        (r) =>
          r.errors.length === 0 && (r.removed > 0 || r.notFound === true)
      );
      const filesWithErrors = mergedResults.filter(
        (r) => r.errors.length > 0
      );
      // Files where the revoke completed cleanly but found nothing to remove
      // — typically because the audit snapshot was stale (perms got cleaned
      // somewhere between the audit and the revoke). Drop them from the UI
      // list too so the operator sees an up-to-date picture.
      const filesAlreadyClean = mergedResults.filter(
        (r) =>
          r.errors.length === 0 &&
          r.removed === 0 &&
          !r.notFound
      );

      // Optimistically update the result lists. A file that revoked cleanly
      // only leaves the list when NO external permissions remain: with a
      // category filter active, its other-category externals are still live
      // sharing, so dropping the whole file would hide real exposure. Instead
      // strip the revoked categories from the row and keep it listed.
      const revokedCategories = new Set(revokeTarget.categories);
      const cleanOutcomes = new Map(
        mergedResults
          .filter((r) => r.errors.length === 0 && !r.stoppedEarly)
          .map((r) => [r.fileId, r] as const)
      );
      const updateFiles = (files: ExternalFile[]): ExternalFile[] =>
        files.flatMap((f) => {
          const outcome = cleanOutcomes.get(f.id);
          if (!outcome) return [f];
          if (outcome.notFound) return [];
          const remaining = f.external.filter(
            (p) => !revokedCategories.has(p.type)
          );
          if (remaining.length === 0) return [];
          return [
            { ...f, external: remaining, externalCount: remaining.length },
          ];
        });
      // Ids that will disappear from the list — selections must drop them too.
      const droppedIds = new Set(
        revokeTarget.files
          .filter((f) => {
            const outcome = cleanOutcomes.get(f.id);
            if (!outcome) return false;
            if (outcome.notFound) return true;
            return f.external.every((p) => revokedCategories.has(p.type));
          })
          .map((f) => f.id)
      );
      if (revokeTarget.scope.kind === "single") {
        setSingleResult((prev) =>
          prev
            ? {
                ...prev,
                files: updateFiles(prev.files),
              }
            : prev
        );
        setSingleSelected((prev) => {
          const next = new Set(prev);
          for (const id of droppedIds) next.delete(id);
          return next;
        });
      } else {
        const idx = revokeTarget.scope.userIndex;
        // Through the live list, so a scan still running can't write the
        // revoked files back on its next flush.
        patchPerUser(
          livePerUser(),
          idx,
          (p) => ({ ...p, files: updateFiles(p.files ?? []) }),
          true
        );
        setTenantSelected((prev) => {
          const cur = new Set(prev[idx] ?? []);
          for (const id of droppedIds) cur.delete(id);
          return { ...prev, [idx]: cur };
        });
      }

      const folderIds = new Set(revokeTarget.files.filter(isFolder).map((f) => f.id));
      const folderCleaned = mergedResults.some((r) => r.removed > 0 && folderIds.has(r.fileId));
      const totalRemovedAsAdmin = mergedResults.reduce(
        (sum, r) => sum + (r.removedAsAdmin ?? 0),
        0
      );
      const adminSummary =
        totalRemovedAsAdmin > 0
          ? ` ${totalRemovedAsAdmin} of those had to be removed as the admin, because they were inherited from a shared drive.`
          : "";
      const errorSummary =
        filesWithErrors.length > 0
          ? ` ${plural(filesWithErrors.length, "file")} could not be changed in full: check ${
              filesWithErrors.length === 1 ? "it" : "them"
            } in Drive.`
          : "";
      const alreadyCleanSummary =
        filesAlreadyClean.length > 0
          ? ` ${plural(filesAlreadyClean.length, "file")} had nothing ${
              folderCleaned
                ? "left to remove: what is inside a folder loses the sharing it got from it"
                : "to remove: the sharing was probably removed since the scan, or is of a kind you did not tick"
            }. Files with no external sharing left were taken off the list.`
          : "";

      // If we removed nothing and only had no-ops (no errors), the operator
      // is almost certainly looking at a stale audit. Make the message tell
      // them that instead of an ambiguous "0 across 0 files".
      const baseMessage =
        totalRemoved === 0 &&
        filesAlreadyClean.length > 0 &&
        filesWithErrors.length === 0
          ? `Nothing needed removing on the ${
              filesAlreadyClean.length === 1
                ? "selected file"
                : `${filesAlreadyClean.length.toLocaleString()} selected files`
            }. Files with no external sharing left were taken off the list. Scan again to refresh it.`
          : `Removed ${totalRemoved} external permission${
              totalRemoved === 1 ? "" : "s"
            } across ${filesCleaned.length} file${
              filesCleaned.length === 1 ? "" : "s"
            }.${adminSummary}${errorSummary}${alreadyCleanSummary}`;

      if (abortedAt) {
        // Earlier batches are always full REVOKE_BATCH_SIZE chunks (the partial
        // is always last), so mergedResults.length matches the number of files
        // sent to the server before the failure.
        const filesProcessed = mergedResults.length;
        const earlierResults = `Before that, ${totalRemoved} permission${
          totalRemoved === 1 ? " was" : "s were"
        } removed across ${filesCleaned.length} of ${plural(filesProcessed, "file")}${
          filesWithErrors.length > 0
            ? ` (${filesWithErrors.length} could not be changed in full)`
            : ""
        }`;
        setRevokeNotice({
          tone: "error",
          message: `The revoke stopped part-way: ${abortedAt.reason.replace(
            /\.$/,
            ""
          )}. ${earlierResults}. Revoke again to finish the rest.`,
        });
      } else {
        setRevokeNotice({
          tone: filesWithErrors.length > 0 ? "error" : "success",
          message: baseMessage,
        });
      }
      setRevokeTarget(null);
    } catch {
      setRevokeNotice({
        tone: "error",
        message: "Something went wrong while revoking. Some of the changes may have been made: scan again to see.",
      });
    } finally {
      setRevokeBusy(false);
    }
  }

  // -------------------------------------------------------------------------
  // Derived
  // -------------------------------------------------------------------------

  // One pass per flush of the results; these were seven passes on every
  // render, including renders that had nothing to do with the scan.
  const tenantSummary = useMemo(
    () => (perUser.length === 0 ? null : summariseOutcomes(perUser)),
    [perUser]
  );
  const cleanCount = tenantSummary?.clean ?? 0;

  // Which users get a card. Users with nothing found are folded away on a
  // large tenant, and only the next few queued users are listed by name: the
  // rest are counted. `rows` holds indices into perUser.
  const tenantRows = useMemo(() => {
    const foldClean = !showClean && cleanCount > CLEAN_ROWS_SHOWN;
    const rows: number[] = [];
    let queuedShown = 0;
    let queuedHidden = 0;
    for (let i = 0; i < perUser.length; i++) {
      const p = perUser[i];
      if (p.status === "pending" || p.status === "skipped") {
        if (queuedShown < QUEUED_ROWS_SHOWN) {
          queuedShown++;
          rows.push(i);
        } else {
          queuedHidden++;
        }
        continue;
      }
      if (foldClean && isCleanOutcome(p)) continue;
      rows.push(i);
    }
    return { rows, queuedHidden };
  }, [perUser, showClean, cleanCount]);
  const shownRows =
    tenantRows.rows.length > cardLimit
      ? tenantRows.rows.slice(0, cardLimit)
      : tenantRows.rows;
  const hiddenCards = tenantRows.rows.length - shownRows.length;

  // Collapse state is keyed by user index and can hold stale entries after a
  // revoke empties a user's file list — count only indices that still have
  // flagged files so the "X of Y collapsed" summary and button states stay
  // truthful.
  const collapsedFlaggedCount = useMemo(() => {
    let n = 0;
    for (const idx of collapsedUsers) {
      if ((perUser[idx]?.files?.length ?? 0) > 0) n++;
    }
    return n;
  }, [collapsedUsers, perUser]);

  const revokeChanges = useMemo(() => {
    if (!revokeTarget) return [];
    const targetCategories = new Set(revokeTarget.categories);
    // Category-aware count: only count permissions that would actually be
    // stripped given the snapshot filter.
    const totalPerms = revokeTarget.files.reduce(
      (sum, f) =>
        sum + f.external.filter((p) => targetCategories.has(p.type)).length,
      0
    );
    const sample = revokeTarget.files
      .slice(0, 5)
      .map((f) => f.name)
      .join(", ");

    const categoryLabels: string[] = [];
    if (targetCategories.has("anyone")) categoryLabels.push(CATEGORY_LABELS.anyone);
    if (targetCategories.has("domain")) categoryLabels.push(CATEGORY_LABELS.domain);
    if (targetCategories.has("user") || targetCategories.has("group")) {
      categoryLabels.push(CATEGORY_LABELS.users);
    }
    if (targetCategories.has("audience")) categoryLabels.push(CATEGORY_LABELS.audience);

    return [
      {
        label: "File owner (the change is made as them)",
        after: revokeTarget.user,
      },
      {
        label: "Files affected",
        after:
          revokeTarget.files.length === 1
            ? sample
            : `${revokeTarget.files.length} files (${sample}${
                revokeTarget.files.length > 5 ? ", …" : ""
              })`,
      },
      {
        label: "Kinds of sharing to remove",
        after: categoryLabels.join(", "),
      },
      {
        label: "External permissions to remove",
        after: `${totalPerms} permission${totalPerms === 1 ? "" : "s"}`,
        emphasis: true,
      },
      {
        label: "Internal collaborators",
        after: "Untouched: only external sharing is removed",
      },
    ];
  }, [revokeTarget]);

  const isBulk = (revokeTarget?.files.length ?? 0) > 1;

  return (
    <>
      <PageHeader
        title="Sharing Audit"
        description="Find Drive files shared outside the organisation, and remove the sharing that should not be there."
      />

      <PageBody>
        <FeedbackAlert message={error ? { type: "error", text: error } : null} />
        <FeedbackAlert
          message={
            revokeNotice
              ? {
                  type: revokeNotice.tone === "success" ? "success" : "warning",
                  text: revokeNotice.message,
                }
              : null
          }
        />
        <FeedbackAlert
          message={
            tenantNote && !tenantLoading && perUser.length === 0
              ? { type: "info", text: tenantNote }
              : null
          }
        />

        {/* Single-user card */}
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <User />
              Audit one user
            </CardTitle>
            <CardDescription>
              Checks every Drive file this user owns for sharing outside the
              organisation. Read-only. A scan stops after 20,000 files and can
              be continued from there.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-2">
            <Label htmlFor="user">User email</Label>
            <div className="flex gap-2">
              <Input
                id="user"
                placeholder="user@yourdomain.com"
                value={user}
                onChange={(e) => setUser(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && !singleLoading && runSingle()}
                disabled={tenantLoading || singleLoading}
              />
              {!singleLoading ? (
                <Button
                  onClick={runSingle}
                  disabled={!user.trim() || tenantLoading}
                >
                  <Search />
                  Scan
                </Button>
              ) : (
                <Button variant="outline" onClick={cancelScan}>
                  <X />
                  Cancel
                </Button>
              )}
            </div>
            {singleLoading && singleResult && (
              <p className="text-xs text-muted-foreground">
                Scanning… {plural(singleResult.scannedFiles, "file")} checked,{" "}
                {singleResult.files.length.toLocaleString()} flagged so far.
              </p>
            )}
            {singleLoading && scanWait && (
              <p className="text-xs text-warning-fg" role="status">
                {scanWait}
              </p>
            )}
          </CardContent>
        </Card>

        {/* Tenant-wide card */}
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Users />
              Audit every user
            </CardTitle>
            <CardDescription className="space-y-2">
              <p>
                Runs the same check for every user. Read-only. Only the first
                1,000 files of each user are checked: anyone with more is
                marked, and can be scanned in full under Audit one user.
              </p>
              <MoreInfo>
                <p>
                  On a large tenant this takes a long time. Scanning the people
                  you are concerned about one at a time is quicker.
                </p>
                <p>
                  Scan suspended users only checks just the accounts that are
                  suspended: a quick way to find sharing left behind by people
                  who have left.
                </p>
              </MoreInfo>
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <label className="flex items-center gap-2 text-sm">
              <Checkbox
                checked={includeSuspended}
                onChange={(e) => setIncludeSuspended(e.target.checked)}
                disabled={tenantLoading}
              />
              Include suspended users in &quot;Scan every user&quot;
            </label>

            <div className="flex flex-wrap items-center gap-2">
              {!tenantLoading ? (
                <>
                  <Button
                    onClick={() => runTenantWide("all")}
                    disabled={singleLoading}
                  >
                    <PlayCircle />
                    Scan every user
                  </Button>
                  <Button
                    onClick={() => runTenantWide("suspended-only")}
                    disabled={singleLoading}
                    variant="outline"
                  >
                    <PlayCircle />
                    Scan suspended users only
                  </Button>
                </>
              ) : (
                <Button variant="outline" onClick={cancelScan}>
                  <X />
                  Cancel
                </Button>
              )}
              {tenantSummary && (
                <Button
                  variant="outline"
                  onClick={() => {
                    const aggregated: AuditResult[] = perUser
                      .filter((p) => p.status === "done" && p.files)
                      .map((p) => ({
                        user: p.user,
                        scannedFiles: p.scannedFiles ?? 0,
                        truncated: p.truncated ?? false,
                        files: p.files ?? [],
                        unreadable: p.unreadable ?? [],
                        unreadableCount: p.unreadableCount ?? 0,
                        unidentifiedPermissions: p.unidentifiedPermissions ?? 0,
                      }));
                    void exportTenantCsv(aggregated);
                  }}
                  disabled={
                    (tenantSummary.flaggedFiles === 0 && tenantSummary.unreadFiles === 0) ||
                    exportBusy
                  }
                >
                  {exportBusy ? <Loader2 className="animate-spin" /> : <Download />}
                  {exportBusy ? "Preparing export…" : "Export CSV"}
                </Button>
              )}
              {tenantSummary && exportBusy && (
                <Button variant="outline" onClick={cancelExport}>
                  <X />
                  Cancel export
                </Button>
              )}
            </div>
            {tenantLoading && scanWait && (
              <p className="text-xs text-warning-fg" role="status">
                {scanWait}
              </p>
            )}
          </CardContent>
        </Card>

        {/* Shared drives: files nobody owns, which the audits above can't see. */}
        <SharedDrivesAudit tenantId={tenantId} />

        {/* Tenant-wide progress + results */}
        {(tenantLoading || perUser.length > 0) && (
          <Card>
            <CardHeader>
              <CardTitle>
                Tenant-wide results{" "}
                {tenantUserCount !== null && (
                  <span className="text-sm font-normal text-muted-foreground">
                    {(tenantSummary?.done ?? 0).toLocaleString()} of{" "}
                    {tenantUserCount.toLocaleString()} scanned
                    {tenantSummary?.errored
                      ? ` · ${tenantSummary.errored.toLocaleString()} failed`
                      : ""}
                  </span>
                )}
              </CardTitle>
              {tenantSummary && (
                <CardDescription>
                  {plural(tenantSummary.flaggedFiles, "flagged file")} across{" "}
                  {plural(tenantSummary.flaggedUsers, "user")}
                  {tenantSummary.truncatedUsers > 0 &&
                    ` · ${plural(tenantSummary.truncatedUsers, "user")} with more than 1,000 files, so not checked in full`}
                  {tenantSummary.unreadFiles > 0 &&
                    ` · ${plural(tenantSummary.unreadFiles, "file")} could not be read, so their sharing is not known`}
                  {scanScope && scopeNote(scanScope) && ` · ${scopeNote(scanScope)}`}
                </CardDescription>
              )}
            </CardHeader>
            <CardContent className="space-y-3">
              {!tenantLoading && tenantSummary && tenantSummary.notScanned > 0 && (
                <Alert variant="warning" className="items-center">
                  <AlertTriangle />
                  <AlertDescription className="flex flex-wrap items-center justify-between gap-3">
                    <span>
                      {halted ?? "The scan was cancelled."}{" "}
                      {tenantSummary.notScanned.toLocaleString()} of{" "}
                      {plural(perUser.length, "user")} have not been scanned.
                    </span>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => void continueTenantWide()}
                      disabled={singleLoading}
                    >
                      <PlayCircle />
                      Scan the rest
                    </Button>
                  </AlertDescription>
                </Alert>
              )}
              {tenantSummary && tenantSummary.unidentified > 0 && (
                <p className="text-xs text-muted-foreground">
                  {unidentifiedNote(tenantSummary.unidentified)}
                </p>
              )}
              <CategoryFilterRow
                value={categoryFilter}
                onChange={setCategoryFilter}
                disabled={revokeBusy}
              />
              {tenantSummary && tenantSummary.flaggedUsers > 0 && (
                <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                  <span>
                    {collapsedFlaggedCount} of{" "}
                    {plural(tenantSummary.flaggedUsers, "user")} collapsed
                  </span>
                  <Button
                    size="xs"
                    variant="outline"
                    onClick={collapseAllUsers}
                    disabled={
                      collapsedFlaggedCount === tenantSummary.flaggedUsers
                    }
                  >
                    <ChevronRight />
                    Collapse all
                  </Button>
                  <Button
                    size="xs"
                    variant="outline"
                    onClick={expandAllUsers}
                    disabled={collapsedFlaggedCount === 0}
                  >
                    <ChevronDown />
                    Expand all
                  </Button>
                </div>
              )}
              <div className="space-y-2">
                {shownRows.map((idx) => {
                  const p = perUser[idx];
                  const isCollapsible =
                    p.status === "done" && (p.files?.length ?? 0) > 0;
                  return (
                    <TenantUserCard
                      key={p.user}
                      p={p}
                      idx={idx}
                      sel={tenantSelected[idx] ?? EMPTY_SELECTION}
                      isCollapsed={isCollapsible && collapsedUsers.has(idx)}
                      revokeBusy={revokeBusy}
                      noCategoriesSelected={noCategoriesSelected}
                      activeCategories={activeCategories}
                      handlers={cardHandlersRef}
                    />
                  );
                })}
                {hiddenCards > 0 && (
                  <Button
                    variant="outline"
                    size="sm"
                    className="w-full"
                    onClick={() => setCardLimit((n) => n + USER_CARDS_STEP)}
                  >
                    Show {Math.min(USER_CARDS_STEP, hiddenCards).toLocaleString()} more
                    {" "}({hiddenCards.toLocaleString()} users not shown)
                  </Button>
                )}
                {tenantRows.queuedHidden > 0 && (
                  <p className="px-1 text-xs text-muted-foreground" data-testid="tenant-queued-note">
                    {tenantLoading
                      ? `${plural(tenantRows.queuedHidden, "more user")} waiting to be scanned`
                      : `${plural(tenantRows.queuedHidden, "more user")} not scanned`}
                  </p>
                )}
                {cleanCount > CLEAN_ROWS_SHOWN && (
                  <Button
                    variant="outline"
                    size="sm"
                    className="w-full"
                    onClick={() => setShowClean((v) => !v)}
                  >
                    {showClean
                      ? "Hide the users with nothing found"
                      : `Show the ${cleanCount.toLocaleString()} users with nothing found`}
                  </Button>
                )}
              </div>
            </CardContent>
          </Card>
        )}

        {/* Single-user results */}
        {singleResult && !tenantLoading && perUser.length === 0 && (
          <Card>
            <CardHeader>
              <CardTitle>
                Results for <span className="break-all">{singleResult.user}</span>
              </CardTitle>
              <CardDescription>
                {plural(singleResult.scannedFiles, "file")} checked ·{" "}
                {singleResult.files.length.toLocaleString()} flagged
              </CardDescription>
              {(singleResult.files.length > 0 || (singleResult.unreadableCount ?? 0) > 0) && (
                <CardAction className="flex flex-wrap items-center justify-end gap-2">
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => void exportSingleCsv(singleResult)}
                    disabled={exportBusy}
                  >
                    {exportBusy ? <Loader2 className="animate-spin" /> : <Download />}
                    {exportBusy ? "Preparing export…" : "Export CSV"}
                  </Button>
                  {exportBusy && (
                    <Button variant="outline" size="sm" onClick={cancelExport}>
                      <X />
                      Cancel export
                    </Button>
                  )}
                </CardAction>
              )}
            </CardHeader>
            <CardContent className="space-y-4">
              {(singleResult.unreadableCount ?? 0) > 0 && (
                <Alert variant="warning">
                  <AlertTriangle />
                  <AlertDescription className="[&_p:not(:last-child)]:mb-1">
                    <p>
                      {(singleResult.unreadableCount ?? 0).toLocaleString()} file
                      {singleResult.unreadableCount === 1 ? "" : "s"} could not
                      be read in full, so whether{" "}
                      {singleResult.unreadableCount === 1 ? "it is" : "they are"}{" "}
                      shared outside is not known. Run the audit again later, or
                      check {singleResult.unreadableCount === 1 ? "it" : "them"} in
                      Drive.
                    </p>
                    <ul className="mt-1 list-disc list-inside text-xs">
                      {(singleResult.unreadable ?? []).slice(0, 10).map((u) => (
                        <li key={u.id}>
                          {u.name} <span className="opacity-80">({u.error})</span>
                        </li>
                      ))}
                    </ul>
                    {(singleResult.unreadableCount ?? 0) > 10 && (
                      <p className="text-xs">
                        The CSV export lists{" "}
                        {(singleResult.unreadableCount ?? 0) > (singleResult.unreadable?.length ?? 0)
                          ? `the first ${singleResult.unreadable?.length ?? 0}`
                          : "them all"}
                        .
                      </p>
                    )}
                  </AlertDescription>
                </Alert>
              )}
              {(singleResult.unidentifiedPermissions ?? 0) > 0 && (
                <p className="text-xs text-muted-foreground">
                  {unidentifiedNote(singleResult.unidentifiedPermissions ?? 0)}
                </p>
              )}
              {singleResult.truncated && !singleLoading && (
                <Alert variant="warning" className="items-center">
                  <AlertTriangle />
                  <AlertDescription className="flex flex-wrap items-center justify-between gap-3">
                    <span>
                      The scan stopped after{" "}
                      {plural(singleResult.scannedFiles, "file")}. The rest of
                      this Drive has not been checked.
                    </span>
                    {singleResult.nextPageToken && (
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={continueSingleScan}
                      >
                        <PlayCircle />
                        Continue scanning
                      </Button>
                    )}
                  </AlertDescription>
                </Alert>
              )}
              {singleResult.files.length === 0 ? (
                <EmptyState>
                  Nothing shared outside the organisation in the{" "}
                  {plural(singleResult.scannedFiles, "file")} checked.
                </EmptyState>
              ) : (
                <div className="space-y-3">
                  <CategoryFilterRow
                    value={categoryFilter}
                    onChange={setCategoryFilter}
                    disabled={revokeBusy}
                  />
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label className="flex items-center gap-2 text-xs text-muted-foreground">
                      <Checkbox
                        checked={
                          singleSelected.size === singleResult.files.length &&
                          singleResult.files.length > 0
                        }
                        onChange={(e) =>
                          setSingleAll(singleResult.files, e.target.checked)
                        }
                      />
                      Select all ({singleResult.files.length})
                    </label>
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        size="sm"
                        variant="destructive"
                        disabled={singleSelected.size === 0 || revokeBusy || noCategoriesSelected || singleLoading}
                        onClick={() =>
                          startRevoke({
                            user: singleResult.user,
                            files: singleResult.files.filter((f) =>
                              singleSelected.has(f.id)
                            ),
                            scope: { kind: "single" },
                            categories: categoriesFromFilter(categoryFilter),
                          })
                        }
                      >
                        <ShieldOff />
                        Review &amp; revoke selected ({singleSelected.size})
                      </Button>
                      {(() => {
                        const matching = singleResult.files.filter((f) =>
                          fileMatchesFilter(f, activeCategories)
                        );
                        return (
                          <Button
                            size="sm"
                            variant="destructive"
                            disabled={
                              matching.length === 0 || revokeBusy || noCategoriesSelected || singleLoading
                            }
                            onClick={() =>
                              startRevoke({
                                user: singleResult.user,
                                files: matching,
                                scope: { kind: "single" },
                                categories: categoriesFromFilter(categoryFilter),
                              })
                            }
                            title={revokeMatchingHint(singleResult.user)}
                          >
                            <ShieldOff />
                            Review &amp; revoke on {plural(matching.length, "matching file")}
                          </Button>
                        );
                      })()}
                    </div>
                  </div>
                  <div className="space-y-2">
                    {(singleResult.files.length > singleFileLimit
                      ? singleResult.files.slice(0, singleFileLimit)
                      : singleResult.files
                    ).map((f) => (
                      <FileRow
                        key={f.id}
                        file={f}
                        selected={singleSelected.has(f.id)}
                        onToggle={() => toggleSingle(f.id)}
                        onRevoke={() =>
                          startRevoke({
                            user: singleResult.user,
                            files: [f],
                            scope: { kind: "single" },
                            categories: categoriesFromFilter(
                              categoryFilterRef.current
                            ),
                          })
                        }
                        revokeDisabled={revokeBusy || noCategoriesSelected || singleLoading}
                      />
                    ))}
                    <ShowMoreFiles
                      total={singleResult.files.length}
                      shown={singleFileLimit}
                      onMore={() => setSingleFileLimit((n) => n + FILE_ROWS_STEP)}
                    />
                  </div>
                </div>
              )}
            </CardContent>
          </Card>
        )}
      </PageBody>

      {/* Confirm dialog — single click for one file, typed REVOKE for bulk */}
      <ConfirmActionDialog
        open={!!revokeTarget}
        onOpenChange={(o) => {
          if (!o && !revokeBusy) {
            setDialogError(null);
            setRevokeTarget(null);
          }
        }}
        title={
          isBulk
            ? `Revoke external sharing on ${revokeTarget?.files.length ?? 0} files`
            : "Revoke external sharing"
        }
        summary="Removes external sharing of the ticked kinds from the listed files. People inside the organisation keep their access."
        tenant={
          tenant ? { name: tenant.name, adminEmail: tenant.adminEmail } : null
        }
        severity={isBulk ? "high" : "medium"}
        confirmPhrase={isBulk ? "REVOKE" : undefined}
        confirmLabel={
          dialogError
            ? "Try again"
            : isBulk
              ? `Revoke on ${revokeTarget?.files.length ?? 0} files`
              : "Revoke external sharing"
        }
        busy={revokeBusy}
        error={dialogError}
        changes={revokeChanges}
        warnings={
          <span>
            This cannot be undone from here. To share a file again, its owner
            has to add each person or link afresh.
          </span>
        }
        onConfirm={confirmRevoke}
      />
    </>
  );
}

/** Empty selection shared across renders so an unselected user's `sel` prop
 * stays reference-equal and the memoized card below can skip re-rendering. */
const EMPTY_SELECTION = new Set<string>();

interface TenantCardHandlers {
  toggleTenant: (userIndex: number, fileId: string) => void;
  setTenantAllForUser: (
    userIndex: number,
    files: ExternalFile[],
    on: boolean
  ) => void;
  toggleUserCollapsed: (userIndex: number) => void;
  startRevoke: (target: RevokeTarget) => void;
  categoryFilter: Record<CategoryKey, boolean>;
}

const TenantUserCard = memo(TenantUserCardBody, (prev, next) =>
  // Same idea as FileRow below: skip re-render unless something this card
  // displays changed. `handlers` is a ref whose identity never changes; the
  // card reads .current at event time so it always calls the live handlers
  // and the live category filter even when it skipped intervening renders.
  prev.p === next.p &&
  prev.sel === next.sel &&
  prev.isCollapsed === next.isCollapsed &&
  prev.revokeBusy === next.revokeBusy &&
  prev.noCategoriesSelected === next.noCategoriesSelected &&
  prev.activeCategories === next.activeCategories
);

function TenantUserCardBody({
  p,
  idx,
  sel,
  isCollapsed,
  revokeBusy,
  noCategoriesSelected,
  activeCategories,
  handlers,
}: {
  p: PerUserOutcome;
  idx: number;
  sel: Set<string>;
  isCollapsed: boolean;
  revokeBusy: boolean;
  noCategoriesSelected: boolean;
  activeCategories: Set<PermissionType>;
  handlers: React.RefObject<TenantCardHandlers>;
}) {
  const flagged = p.files ?? [];
  const allSelected = flagged.length > 0 && sel.size === flagged.length;
  const matching = flagged.filter((f) => fileMatchesFilter(f, activeCategories));
  const isCollapsible = p.status === "done" && flagged.length > 0;
  // A user can have a thousand flagged files; list the first few and add more
  // on request. "Select all" and the revoke buttons still act on all of them.
  const [fileLimit, setFileLimit] = useState(FILE_ROWS_STEP);
  const listed = flagged.length > fileLimit ? flagged.slice(0, fileLimit) : flagged;
  return (
    // content-visibility: a card that is off screen is not styled, laid out or
    // painted until it is scrolled near, so what each update to the list costs
    // follows what is on screen and not how many files the tenant has flagged.
    // Its text stays findable with the browser's find-in-page.
    <div className="rounded-lg border bg-muted/30 px-3 py-2 [content-visibility:auto] [contain-intrinsic-size:auto_2.75rem]">
      <div
        className={cn(
          "flex items-center justify-between gap-3",
          isCollapsible &&
            "-mx-1 cursor-pointer rounded px-1 py-0.5 select-none hover:bg-muted/60"
        )}
        onClick={
          isCollapsible
            ? () => handlers.current.toggleUserCollapsed(idx)
            : undefined
        }
        role={isCollapsible ? "button" : undefined}
        tabIndex={isCollapsible ? 0 : undefined}
        aria-expanded={isCollapsible ? !isCollapsed : undefined}
        onKeyDown={
          isCollapsible
            ? (e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  handlers.current.toggleUserCollapsed(idx);
                }
              }
            : undefined
        }
      >
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          {isCollapsible && (
            <ChevronRight
              aria-hidden
              className={cn(
                "size-3.5 shrink-0 text-muted-foreground transition-transform",
                !isCollapsed && "rotate-90"
              )}
            />
          )}
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-medium" title={p.user}>
              {p.user}
            </p>
            {p.status === "running" && (
              <p className="flex items-center gap-1 text-xs text-muted-foreground">
                <Loader2 className="size-3 animate-spin" /> Scanning…
              </p>
            )}
            {p.status === "done" && (
              <p className="text-xs text-muted-foreground">
                {p.truncated ? "Only the first " : ""}
                {plural(p.scannedFiles ?? 0, "file")} checked
                {flagged.length === 0 ? " · nothing flagged" : ""}
                {(p.unreadableCount ?? 0) > 0 && (
                  <span className="text-warning-fg">
                    {" "}· {p.unreadableCount} not read
                    {p.unreadable && p.unreadable.length > 0
                      ? ` (${p.unreadable
                          .slice(0, 3)
                          .map((u) => u.name)
                          .join(", ")}${(p.unreadableCount ?? 0) > 3 ? ", …" : ""})`
                      : ""}
                  </span>
                )}
              </p>
            )}
            {p.status === "error" && (
              <p className="text-xs text-danger-fg">{p.error}</p>
            )}
            {p.status === "skipped" && (
              <p className="text-xs text-muted-foreground">
                Not scanned{p.error ? `: ${p.error}` : ""}
              </p>
            )}
            {p.status === "pending" && (
              <p className="text-xs text-muted-foreground">Waiting…</p>
            )}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {isCollapsed && sel.size > 0 && (
            <Badge variant="info">{sel.size} selected</Badge>
          )}
          {p.status === "done" && flagged.length > 0 && (
            <Badge variant="warning">{flagged.length} flagged</Badge>
          )}
        </div>
      </div>

      {p.status === "done" && flagged.length > 0 && !isCollapsed && (
        <div className="mt-2 space-y-2 pl-3 border-l-2 border-warning/40">
          <div className="flex flex-wrap items-center justify-between gap-2 pb-1">
            <label className="flex items-center gap-2 text-xs text-muted-foreground">
              <Checkbox
                checked={allSelected}
                onChange={(e) =>
                  handlers.current.setTenantAllForUser(
                    idx,
                    flagged,
                    e.target.checked
                  )
                }
              />
              Select all
            </label>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                size="xs"
                variant="destructive"
                disabled={sel.size === 0 || revokeBusy || noCategoriesSelected}
                onClick={() =>
                  handlers.current.startRevoke({
                    user: p.user,
                    files: flagged.filter((f) => sel.has(f.id)),
                    scope: { kind: "tenant", userIndex: idx },
                    categories: categoriesFromFilter(
                      handlers.current.categoryFilter
                    ),
                  })
                }
              >
                <ShieldOff />
                Review &amp; revoke selected ({sel.size})
              </Button>
              <Button
                size="xs"
                variant="destructive"
                disabled={
                  matching.length === 0 || revokeBusy || noCategoriesSelected
                }
                onClick={() =>
                  handlers.current.startRevoke({
                    user: p.user,
                    files: matching,
                    scope: { kind: "tenant", userIndex: idx },
                    categories: categoriesFromFilter(
                      handlers.current.categoryFilter
                    ),
                  })
                }
                title={revokeMatchingHint(p.user)}
              >
                <ShieldOff />
                Review &amp; revoke on {plural(matching.length, "matching file")}
              </Button>
            </div>
          </div>
          <div className="space-y-1.5">
            {listed.map((f) => (
              <FileRow
                key={f.id}
                file={f}
                selected={sel.has(f.id)}
                onToggle={() => handlers.current.toggleTenant(idx, f.id)}
                onRevoke={() =>
                  handlers.current.startRevoke({
                    user: p.user,
                    files: [f],
                    scope: { kind: "tenant", userIndex: idx },
                    categories: categoriesFromFilter(
                      handlers.current.categoryFilter
                    ),
                  })
                }
                revokeDisabled={revokeBusy || noCategoriesSelected}
              />
            ))}
            <ShowMoreFiles
              total={flagged.length}
              shown={fileLimit}
              onMore={() => setFileLimit((n) => n + FILE_ROWS_STEP)}
            />
          </div>
        </div>
      )}
    </div>
  );
}

/** "Show more" under a file list that is longer than what is on screen. */
function ShowMoreFiles({
  total,
  shown,
  onMore,
}: {
  total: number;
  shown: number;
  onMore: () => void;
}) {
  if (total <= shown) return null;
  const hidden = total - shown;
  return (
    <Button variant="outline" size="xs" className="w-full" onClick={onMore}>
      Show {Math.min(FILE_ROWS_STEP, hidden).toLocaleString()} more (
      {hidden.toLocaleString()} files not shown)
    </Button>
  );
}

const FileRow = memo(_FileRow, (prev, next) =>
  // Skip re-render unless something the row actually displays changed. The
  // onToggle/onRevoke closures are recreated every parent render but are safe to
  // keep stale: they only call setState-style handlers with values that are
  // stable per row (file id, user index), and the one changeable input — the
  // category filter used by revoke — is read live from a ref, not captured here.
  // This stops a single checkbox toggle from re-rendering every row across a
  // multi-thousand-file tenant-wide scan.
  prev.file === next.file &&
  prev.selected === next.selected &&
  prev.revokeDisabled === next.revokeDisabled
);

function _FileRow({
  file,
  selected,
  onToggle,
  onRevoke,
  revokeDisabled,
}: {
  file: ExternalFile;
  selected: boolean;
  onToggle: () => void;
  onRevoke: () => void;
  revokeDisabled: boolean;
}) {
  return (
    <div className="rounded-md border bg-background p-2.5">
      <div className="flex items-start gap-3">
        <Checkbox
          checked={selected}
          onChange={onToggle}
          className="mt-1"
          aria-label={`Select ${file.name}`}
        />
        <div className="min-w-0 flex-1">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-medium" title={file.name}>
                {file.name}
              </p>
              <p className="text-xs text-muted-foreground">
                {fileKind(file.mimeType)}
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              {googleLink(file.webViewLink) && (
                <a
                  href={googleLink(file.webViewLink) ?? undefined}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex items-center gap-1 text-xs text-primary hover:underline"
                >
                  Open <ExternalLink className="size-3" />
                </a>
              )}
              <Button
                size="xs"
                variant="destructive"
                onClick={onRevoke}
                disabled={revokeDisabled}
              >
                <ShieldOff />
                Review &amp; revoke
              </Button>
            </div>
          </div>
          <div className="mt-1.5 flex flex-wrap gap-1.5">
            {file.external.map((p, i) => (
              <Badge
                key={i}
                variant={p.type === "anyone" ? "destructive" : "warning"}
                title={PERMISSION_KIND[p.type]}
              >
                {permissionIcon(p.type)}
                {permissionLabel(p)} ({p.role})
              </Badge>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

function CategoryFilterRow({
  value,
  onChange,
  disabled,
}: {
  value: Record<CategoryKey, boolean>;
  onChange: (next: Record<CategoryKey, boolean>) => void;
  disabled: boolean;
}) {
  const noneSelected = !Object.values(value).some(Boolean);
  return (
    <div className="rounded-md border bg-muted/30 p-3">
      <p className="mb-2 text-xs font-medium text-muted-foreground">
        Kinds of sharing a revoke removes
      </p>
      <div className="flex flex-wrap gap-x-4 gap-y-2 text-sm">
        {(Object.keys(CATEGORY_LABELS) as CategoryKey[]).map((key) => (
          <label key={key} className="flex items-center gap-2">
            <Checkbox
              checked={value[key]}
              onChange={(e) =>
                onChange({ ...value, [key]: e.target.checked })
              }
              disabled={disabled}
            />
            {CATEGORY_LABELS[key]}
          </label>
        ))}
      </div>
      {value.audience && (
        <p className="mt-2 text-xs text-warning-fg">
          Taking a file from a target audience takes it from the colleagues in it.
        </p>
      )}
      {noneSelected && (
        <p className="mt-2 text-xs text-danger-fg">
          Tick at least one: nothing can be revoked until you do.
        </p>
      )}
    </div>
  );
}
