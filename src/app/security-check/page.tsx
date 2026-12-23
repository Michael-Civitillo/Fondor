"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Button, buttonVariants } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { PageBody, PageHeader } from "@/components/page-header";
import { EmptyState } from "@/components/empty-state";
import { MoreInfo } from "@/components/more-info";
import { FeedbackAlert, type Feedback } from "@/components/feedback-alert";
import { ConfirmActionDialog } from "@/components/confirm-action-dialog";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronRight,
  CircleDashed,
  Clock,
  Download,
  Forward,
  KeyRound,
  Loader2,
  MailCheck,
  PlayCircle,
  Plug,
  ShieldAlert,
  ShieldCheck,
  Waypoints,
  X,
  XCircle,
} from "lucide-react";
import { downloadCsv, type CsvRow } from "@/lib/csv-download";
import { askForStep, sentence } from "@/lib/job-request";
import { cn } from "@/lib/utils";
import { forTenant, tfetch, useCurrentTenant, tenantPinProblem } from "@/lib/tenant-client";
import { useLeaveGuard } from "@/lib/use-leave-guard";
import {
  accessOf,
  compareApps,
  delegationNeedsReview,
  emailAuthKeys,
  findingKey,
  INACTIVE_DEFAULT_DAYS,
  INACTIVE_THRESHOLDS,
  isInactiveAt,
  mergeAppGrants,
  mergeSorted,
  REVOKE_APP_BATCH,
  SNAPSHOT_MAX_KEYS,
  snapshotKeys,
  summariseAccess,
  type AccessLevel,
  type AppGrant,
  type CheckName,
  type DelegatedClient,
  type DelegationReport,
  type ForwardingFinding,
  type InactiveFinding,
  type ScanSnapshot,
  type SecurityCheckPage,
  type TwoStepFinding,
  type UnreadAccount,
} from "@/lib/security-check";
import type { OwnKeyResult } from "@/lib/preflight";
import {
  emailAuthIncomplete,
  emailAuthNeedsReview,
  type DomainEmailAuth,
  type EmailAuthReport,
  type RecordCheck,
  type Verdict,
} from "@/lib/email-auth";

type CheckId = CheckName;
type Status =
  | "idle"
  | "running"
  | "good"
  | "warning"
  | "critical"
  | "incomplete"
  | "quiet";

interface Totals {
  accounts: number;
  skippedSuspended: number;
  activeAccounts: number;
  admins: number;
  mailboxesChecked: number;
  withoutMailbox: number;
  internalForwards: number;
  appsChecked: number;
  mailboxErrors: number;
  appErrors: number;
}

const NO_TOTALS: Totals = {
  accounts: 0,
  skippedSuspended: 0,
  activeAccounts: 0,
  admins: 0,
  mailboxesChecked: 0,
  withoutMailbox: 0,
  internalForwards: 0,
  appsChecked: 0,
  mailboxErrors: 0,
  appErrors: 0,
};

/** A finding the operator has chosen to fix, awaiting their confirmation. */
type Fix =
  | { type: "forwarding"; finding: ForwardingFinding }
  | { type: "app-user"; app: AppGrant; user: string }
  | { type: "app-all"; app: AppGrant };

/** People listed individually (each with its own Revoke) under an app. */
const APP_USERS_SHOWN = 50;

/** Rows shown per list until the operator asks for the rest. */
const ROW_LIMIT = 100;
/** Rows each "show more" adds to a list longer than that. */
const ROW_STEP = 1000;

/** Administrators first, then by address. */
const compareTwoStep = (a: TwoStepFinding, b: TwoStepFinding) =>
  Number(b.admin) - Number(a.admin) || a.user.localeCompare(b.user);

/** Longest idle first; unknown age leads because it is the least certain. */
const compareInactive = (a: InactiveFinding, b: InactiveFinding) =>
  (b.idleDays ?? Number.MAX_SAFE_INTEGER) - (a.idleDays ?? Number.MAX_SAFE_INTEGER) ||
  a.user.localeCompare(b.user);
/** Per-account failure details kept for display; the counts are exact. */
const UNREAD_DETAIL_LIMIT = 200;

const STATUS: Record<
  Status,
  { label: string; icon: typeof CheckCircle2; className: string; spin?: boolean }
> = {
  idle: { label: "Not checked yet", icon: CircleDashed, className: "text-muted-foreground" },
  running: { label: "Checking…", icon: Loader2, className: "text-muted-foreground", spin: true },
  good: { label: "Nothing found", icon: CheckCircle2, className: "text-success-fg" },
  warning: { label: "Worth a look", icon: AlertTriangle, className: "text-warning-fg" },
  critical: { label: "Needs attention", icon: ShieldAlert, className: "text-danger-fg" },
  incomplete: { label: "Incomplete", icon: CircleDashed, className: "text-muted-foreground" },
  // For a check that can only see recent history: nothing to act on, which is
  // not the same as a clean bill of health.
  quiet: {
    label: "Nothing recent to review",
    icon: CircleDashed,
    className: "text-muted-foreground",
  },
};

const VERDICT: Record<
  Verdict,
  { label: string; icon: typeof CheckCircle2; className: string }
> = {
  ok: { label: "In place", icon: CheckCircle2, className: "text-success-fg" },
  warn: { label: "Weak", icon: AlertTriangle, className: "text-warning-fg" },
  bad: { label: "Missing or broken", icon: ShieldAlert, className: "text-danger-fg" },
  unknown: { label: "Can't tell", icon: CircleDashed, className: "text-muted-foreground" },
  error: { label: "Not checked", icon: CircleDashed, className: "text-muted-foreground" },
};

const ACCESS: Record<
  AccessLevel,
  { label: string; variant: "destructive" | "warning" | "outline" }
> = {
  high: { label: "Broad access", variant: "destructive" },
  medium: { label: "Some access", variant: "warning" },
  low: { label: "Sign-in only", variant: "outline" },
};

/** The checks by name, for saying which of them something is about. */
const CHECK_NAME: Record<CheckId, string> = {
  twoStep: "2-Step Verification",
  inactive: "Inactive accounts",
  forwarding: "Mail forwarding",
  apps: "Connected apps",
  delegation: "Domain-wide delegation",
  emailAuth: "Email spoofing protection",
};

/** What a scan has gathered beside the lists on screen, and where it got to. */
interface ScanProgress {
  apps: Map<string, AppGrant>;
  /** The page of accounts to ask for next. */
  pageToken: string | null;
  pages: number;
  /** Every account that could not be read: the page shows the first few. */
  unread: { forwarding: string[]; apps: string[] };
}

const LOST_ANSWER =
  "No answer came back from the server, so this may already be done. Trying again is safe.";

/** Baseline entries naming an account a check couldn't read in that scan. */
const UNREAD_KEY = { forwarding: "unread|forwarding|", apps: "unread|apps|" } as const;

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n.toLocaleString()} ${n === 1 ? one : many}`;
}

function formatDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}

function formatIdle(days: number): string {
  if (days < 60) return `${days} days`;
  if (days < 365) return `${Math.floor(days / 30.44)} months`;
  const years = Math.floor(days / 365);
  const months = Math.floor((days - years * 365) / 30.44);
  const y = `${years} year${years === 1 ? "" : "s"}`;
  return months > 0 ? `${y} ${months} month${months === 1 ? "" : "s"}` : y;
}

function csvRows(
  twoStep: TwoStepFinding[],
  inactive: InactiveFinding[],
  forwarding: ForwardingFinding[],
  apps: AppGrant[],
  delegated: DelegatedClient[],
  domains: DomainEmailAuth[],
  /** Why these results don't cover the whole tenant, when they don't. */
  incomplete: string | null = null
): CsvRow[] {
  const rows: CsvRow[] = [
    ["check", "account", "name", "administrator", "finding", "target", "detail"],
  ];
  // First, so a file passed on later can't be read as a full picture.
  if (incomplete) rows.push(["INCOMPLETE", "", "", "", incomplete, "", ""]);
  for (const f of twoStep) {
    rows.push([
      "No 2-Step Verification",
      f.user,
      f.name,
      f.admin ? "yes" : "no",
      "Not enrolled in 2-Step Verification",
      "",
      f.orgUnitPath,
    ]);
  }
  for (const f of inactive) {
    rows.push([
      "Inactive account",
      f.user,
      f.name,
      f.admin ? "yes" : "no",
      f.lastLoginTime ? `Last sign-in ${f.lastLoginTime}` : "Never signed in",
      "",
      f.idleDays === null ? "age unknown" : `${f.idleDays} days idle`,
    ]);
  }
  for (const f of forwarding) {
    rows.push([
      "Mail forwarded outside",
      f.user,
      f.name,
      "",
      f.kind === "auto-forward" ? "Mailbox forwarding" : "Forwarding filter",
      f.target,
      f.detail,
    ]);
  }
  for (const app of apps) {
    const access = summariseAccess(app.scopes);
    for (const user of app.users) {
      rows.push([
        "Connected app",
        user,
        "",
        "",
        `${app.name || "(unnamed app)"}: ${ACCESS[access.level].label}`,
        app.clientId,
        app.scopes.join(" "),
      ]);
    }
  }
  for (const client of delegated) {
    rows.push([
      "Domain-wide delegation",
      client.lastActor,
      "",
      "",
      `${client.status === "authorized" ? "Delegation granted" : "Delegation removed"}${
        client.ownApp ? " (Open Admin's own service account)" : ""
      } on ${client.lastChange}`,
      client.clientId,
      client.scopes.join(" "),
    ]);
  }
  for (const d of domains) {
    for (const [name, check] of [
      ["SPF", d.spf],
      ["DKIM", d.dkim],
      ["DMARC", d.dmarc],
    ] as Array<[string, RecordCheck]>) {
      if (check.verdict === "ok") continue;
      rows.push([
        "Email authentication",
        d.domain,
        "",
        "",
        `${name}: ${VERDICT[check.verdict].label}`,
        check.record ?? "",
        check.summary,
      ]);
    }
  }
  return rows;
}

function Tile({
  icon: Icon,
  label,
  value,
  note,
  status,
  fresh = 0,
  selected,
  onSelect,
}: {
  icon: typeof CheckCircle2;
  label: string;
  value: string;
  note: string;
  status: Status;
  /** Findings in this check that the previous scan did not have. */
  fresh?: number;
  selected: boolean;
  onSelect: () => void;
}) {
  const s = STATUS[status];
  const StatusIcon = s.icon;
  return (
    <button
      type="button"
      onClick={onSelect}
      aria-pressed={selected}
      className={cn(
        "flex flex-col gap-3 rounded-xl border bg-card p-4 text-left transition-colors outline-none",
        "hover:bg-muted/40 focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/40",
        selected ? "border-primary ring-1 ring-primary" : "border-border"
      )}
    >
      <span className="flex min-h-10 items-start gap-2 text-sm text-muted-foreground xl:min-h-0">
        <Icon className="mt-0.5 h-4 w-4 shrink-0" />
        {label}
      </span>
      <span className="flex items-center gap-2">
        <span className="text-3xl font-semibold tabular-nums tracking-tight">{value}</span>
        {fresh > 0 && <Badge variant="accent">{fresh.toLocaleString()} new</Badge>}
      </span>
      <span className="text-xs text-muted-foreground">{note}</span>
      <span
        className={cn("mt-auto flex items-center gap-1.5 text-xs font-medium", s.className)}
      >
        <StatusIcon className={cn("h-3.5 w-3.5", s.spin && "animate-spin")} />
        {s.label}
      </span>
    </button>
  );
}

function Person({ name, user }: { name: string; user: string }) {
  const text = name ? `${name} · ${user}` : user;
  return (
    <p className="truncate text-sm font-medium" title={text}>
      {text}
    </p>
  );
}

export default function SecurityCheck() {
  const { tenant, id: tenantId } = useCurrentTenant();

  const [scanning, setScanning] = useState(false);
  const [done, setDone] = useState(false);
  // Why a finished scan does not cover the whole tenant, if it doesn't.
  const [stopped, setStopped] = useState<"cancelled" | "failed" | null>(null);
  const [totals, setTotals] = useState<Totals | null>(null);
  const [twoStep, setTwoStep] = useState<TwoStepFinding[]>([]);
  const [inactive, setInactive] = useState<InactiveFinding[]>([]);
  const [forwarding, setForwarding] = useState<ForwardingFinding[]>([]);
  const [apps, setApps] = useState<AppGrant[]>([]);
  const [mailboxErrors, setMailboxErrors] = useState<UnreadAccount[]>([]);
  const [appErrors, setAppErrors] = useState<UnreadAccount[]>([]);
  // Domain-wide delegation is tenant-wide, so it is one request beside the
  // account scan rather than part of each page of it.
  const [delegation, setDelegation] = useState<DelegationReport | null>(null);
  const [delegationError, setDelegationError] = useState<string | null>(null);
  const [delegationLoading, setDelegationLoading] = useState(false);
  // Email authentication is tenant-wide too: one request, public DNS.
  const [emailAuth, setEmailAuth] = useState<EmailAuthReport | null>(null);
  const [emailAuthError, setEmailAuthError] = useState<string | null>(null);
  const [emailAuthLoading, setEmailAuthLoading] = useState(false);
  const [openDomain, setOpenDomain] = useState<string | null>(null);
  // The direct test of Open Admin's own key, run only when asked for.
  const [ownKey, setOwnKey] = useState<OwnKeyResult | null>(null);
  const [ownKeyError, setOwnKeyError] = useState<string | null>(null);
  const [ownKeyBusy, setOwnKeyBusy] = useState(false);
  const [message, setMessage] = useState<Feedback | null>(null);

  const [selected, setSelected] = useState<CheckId>("twoStep");
  const [threshold, setThreshold] = useState<number>(INACTIVE_DEFAULT_DAYS);
  // Rows of the open list on screen; "show more" adds ROW_STEP at a time.
  const [rowLimit, setRowLimit] = useState(ROW_LIMIT);
  const [openApp, setOpenApp] = useState<string | null>(null);
  const [openClient, setOpenClient] = useState<string | null>(null);
  const [showUnread, setShowUnread] = useState(false);
  const [fix, setFix] = useState<Fix | null>(null);
  const [fixBusy, setFixBusy] = useState(false);
  const [fixError, setFixError] = useState<string | null>(null);
  // The scan before this one, read when a scan starts: what "new" is measured
  // against. null means there is nothing to compare with.
  const [baseline, setBaseline] = useState<{
    completedAt: string;
    keys: Set<string>;
    covered: Set<string>;
  } | null>(null);
  // Why there is no baseline when the server could not say whether there is one.
  const [baselineError, setBaselineError] = useState<string | null>(null);
  /** What the scan is waiting for before it tries again. */
  const [waiting, setWaiting] = useState<string | null>(null);
  const [onlyNew, setOnlyNew] = useState(false);

  const progressRef = useRef<ScanProgress | null>(null);
  // Changes to the remembered scan go to the server one after another.
  const remembering = useRef<Promise<unknown>>(Promise.resolve());
  // The run whose result has been stored as the next baseline, so a finished
  // scan is remembered once however often the page re-renders afterwards.
  const savedRunRef = useRef<AbortController | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const tenantIdRef = useRef(tenantId);
  tenantIdRef.current = tenantId;

  const reset = () => {
    setDone(false);
    setStopped(null);
    setTotals(null);
    setTwoStep([]);
    setInactive([]);
    setForwarding([]);
    setApps([]);
    setMailboxErrors([]);
    setAppErrors([]);
    setDelegation(null);
    setDelegationError(null);
    setDelegationLoading(false);
    setEmailAuth(null);
    setEmailAuthError(null);
    setEmailAuthLoading(false);
    setOpenDomain(null);
    setOwnKey(null);
    setOwnKeyError(null);
    setOwnKeyBusy(false);
    setRowLimit(ROW_LIMIT);
    setOpenApp(null);
    setOpenClient(null);
    setShowUnread(false);
    setFix(null);
    setFixBusy(false);
    setFixError(null);
    setBaseline(null);
    setBaselineError(null);
    setWaiting(null);
    setOnlyNew(false);
  };

  // Findings from tenant A must never be read as tenant B's: stop any scan in
  // flight and clear the page when the tenant changes.
  useEffect(() => {
    abortRef.current?.abort();
    setScanning(false);
    setMessage(null);
    reset();
  }, [tenantId]);

  useEffect(() => () => abortRef.current?.abort(), []);

  useLeaveGuard(
    scanning
      ? "The check is still running. Leave this page and it stops, and what it found so far is lost?"
      : null
  );

  /** Check the whole tenant, or with `rest` go on where a check stopped. */
  const runCheck = async (rest = false) => {
    // Not before the tenant list has loaded: a run with no tenant pinned
    // goes to whichever tenant the server has active.
    const pinProblem = tenantPinProblem(tenantId);
    if (pinProblem) {
      setMessage({ type: "error", text: pinProblem });
      return;
    }

    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;
    const pinnedTenantId = tenantId;

    setMessage(null);
    let progress = progressRef.current;
    if (rest && progress) {
      setStopped(null);
      setDone(false);
      // Access revoked since the check stopped must not come back.
      progress.apps = mergeAppGrants(new Map(), apps);
    } else {
      rest = false;
      reset();
      progress = {
        apps: new Map(),
        pageToken: null,
        pages: 0,
        unread: { forwarding: [], apps: [] },
      };
      progressRef.current = progress;
      setTotals(NO_TOTALS);
    }
    const { unread } = progress;
    setScanning(true);

    // False once another run has started or the tenant has changed: a slow
    // answer from this run must not land in what is shown then.
    const current = () =>
      tenantIdRef.current === pinnedTenantId && abortRef.current === ac;
    const ask = <T,>(url: string, onWait?: (note: string | null) => void) =>
      askForStep<T>(() => tfetch(url, { signal: ac.signal }, pinnedTenantId), {
        signal: ac.signal,
        onWait: (note) => {
          if (current()) onWait?.(note);
        },
      });

    // Not awaited: the admin log is read while the accounts are scanned.
    const tenantWide = async <T,>(
      url: string,
      onData: (data: T) => void,
      onError: (error: string | null) => void,
      setLoading: (loading: boolean) => void
    ) => {
      setLoading(true);
      onError(null);
      try {
        const reply = await ask<T>(url);
        if (!current()) return;
        if (reply.ok) onData(reply.data);
        else onError(sentence(reply.error));
      } catch {
        // Cancelled, or the tenant changed.
      } finally {
        if (current()) setLoading(false);
      }
    };
    if (!rest || !delegation) {
      void tenantWide<DelegationReport>(
        "/api/admin/security-check/delegation",
        setDelegation,
        setDelegationError,
        setDelegationLoading
      );
    }
    if (!rest || !emailAuth) {
      void tenantWide<EmailAuthReport>(
        "/api/admin/security-check/email-auth",
        setEmailAuth,
        setEmailAuthError,
        setEmailAuthLoading
      );
    }

    const addPage = (page: SecurityCheckPage) => {
      setTotals((t) => {
        const prev = t ?? NO_TOTALS;
        return {
          accounts: prev.accounts + page.accounts,
          skippedSuspended: prev.skippedSuspended + page.skippedSuspended,
          activeAccounts: prev.activeAccounts + page.activeAccounts,
          admins: prev.admins + page.admins,
          mailboxesChecked: prev.mailboxesChecked + page.mailboxesChecked,
          withoutMailbox: prev.withoutMailbox + page.withoutMailbox,
          internalForwards: prev.internalForwards + page.internalForwards,
          appsChecked: prev.appsChecked + page.appsChecked,
          mailboxErrors: prev.mailboxErrors + page.mailboxErrors.length,
          appErrors: prev.appErrors + page.appErrors.length,
        };
      });
      if (page.withoutTwoStep.length > 0) {
        setTwoStep((prev) => mergeSorted(prev, page.withoutTwoStep, compareTwoStep));
      }
      if (page.inactive.length > 0) {
        setInactive((prev) => mergeSorted(prev, page.inactive, compareInactive));
      }
      if (page.externalForwarding.length > 0) {
        setForwarding((prev) => prev.concat(page.externalForwarding));
      }
      if (page.apps.length > 0) {
        mergeAppGrants(progress.apps, page.apps);
        // In the order found while the scan runs; sorted once it stops.
        // Sorting every page made a large tenant's scan stutter.
        setApps([...progress.apps.values()].map((a) => ({ ...a })));
      }
      const firstFew = (more: UnreadAccount[]) => (prev: UnreadAccount[]) =>
        prev.length >= UNREAD_DETAIL_LIMIT || more.length === 0
          ? prev
          : [...prev, ...more].slice(0, UNREAD_DETAIL_LIMIT);
      setMailboxErrors(firstFew(page.mailboxErrors));
      setAppErrors(firstFew(page.appErrors));
      for (const e of page.mailboxErrors) unread.forwarding.push(e.user);
      for (const e of page.appErrors) unread.apps.push(e.user);
    };

    // Why the check can't go on, when it can't.
    let halted: string | null = null;
    try {
      // What the last finished scan found, so this one can mark what is new.
      if (!rest) {
        const last = await ask<ScanSnapshot | null>(
          "/api/admin/security-check/history",
          setWaiting
        );
        if (!current()) return;
        if (!last.ok) {
          setBaselineError(sentence(last.error));
        } else if (last.data) {
          setBaseline({
            completedAt: last.data.completedAt,
            keys: new Set<string>(last.data.keys),
            covered: new Set<string>(last.data.covered),
          });
        }
      }

      do {
        const qs = new URLSearchParams();
        if (progress.pageToken) qs.set("pageToken", progress.pageToken);
        const reply = await ask<SecurityCheckPage>(
          `/api/admin/security-check?${qs.toString()}`,
          setWaiting
        );
        if (!current()) return;
        if (!reply.ok) {
          halted = sentence(reply.error);
          break;
        }
        addPage(reply.data);
        progress.pages++;
        progress.pageToken = reply.data.nextPageToken;
      } while (progress.pageToken);
    } catch {
      // Cancelled, or the tenant changed: nothing else ends up here.
    }

    if (!current()) return;
    setWaiting(null);
    setScanning(false);
    if (halted !== null && progress.pages === 0) {
      // Not one account checked: an error, not a result.
      setTotals(null);
      setMessage({ type: "error", text: halted });
      return;
    }
    setApps([...progress.apps.values()].map((a) => ({ ...a })).sort(compareApps));
    if (halted !== null) {
      setStopped("failed");
      setMessage({
        type: "error",
        text: `The check stopped part-way. ${halted} What was found before that is shown below.`,
      });
    } else if (ac.signal.aborted) {
      setStopped("cancelled");
    }
    setDone(true);
  };

  const cancelCheck = () => abortRef.current?.abort();

  /** Change what the server remembers of the last scan, in the order asked. */
  const remember = (change: Partial<ScanSnapshot> & { forget?: string[] }) => {
    remembering.current = remembering.current
      .then(() => postJson("/api/admin/security-check/history", change))
      .catch(() => {
        // Losing it costs the next scan its "new" markers, nothing more.
      });
  };

  const postJson = (url: string, body: unknown) =>
    tfetch(
      url,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      },
      tenantId
    );

  const openFix = (next: Fix) => {
    setMessage(null);
    setFixError(null);
    setFix(next);
  };

  const fixForwarding = async (f: ForwardingFinding) => {
    setFixBusy(true);
    setFixError(null);
    try {
      const res = await postJson("/api/admin/security-check/forwarding", {
        user: f.user,
        kind: f.kind,
        filterId: f.filterId ?? undefined,
        target: f.target,
        // The dialog only enables Confirm once this exact address was typed.
        confirm: f.user,
      });
      const result = await res.json();
      if (!result.success) {
        // Stay in the dialog: that is where the operator is looking.
        setFixError(result.error || "The change could not be made");
        return;
      }
      setForwarding((prev) => prev.filter((x) => x !== f));
      // Put right, so no longer known: should it come back, it is new. Unless
      // another filter still sends the same mail to the same address.
      const key = findingKey.forwarding(f);
      if (!forwarding.some((x) => x !== f && findingKey.forwarding(x) === key)) {
        remember({ forget: [key] });
      }
      setFix(null);
      setMessage({
        type: "success",
        text: !result.data?.changed
          ? `${f.user} was already no longer forwarding to ${f.target}`
          : f.kind === "filter"
            ? `Deleted the filter that forwarded ${f.user}'s mail to ${f.target}`
            : `Turned off forwarding from ${f.user} to ${f.target}`,
      });
    } catch {
      setFixError(LOST_ANSWER);
    } finally {
      setFixBusy(false);
    }
  };

  const revokeApp = async (app: AppGrant, users: string[]) => {
    if (users.length === 0) {
      setFix(null);
      return;
    }
    setFixBusy(true);
    setFixError(null);
    const single = users.length === 1;
    const revoked: string[] = [];
    let firstError: string | null = null;
    let failed = 0;
    let lost = false;
    try {
      for (let i = 0; i < users.length; i += REVOKE_APP_BATCH) {
        const batch = users.slice(i, i + REVOKE_APP_BATCH);
        const res = await postJson("/api/admin/security-check/revoke-app", {
          clientId: app.clientId,
          users: batch,
          batchOf: users.length,
          confirm: single ? users[0] : "REVOKE",
        });
        const result = await res.json();
        if (!result.success) {
          failed += users.length - i;
          firstError ??= result.error || "The request was refused";
          break;
        }
        for (const r of result.data.results as Array<{ user: string; error?: string }>) {
          if (r.error) {
            failed++;
            firstError ??= `${r.user}: ${r.error}`;
          } else {
            revoked.push(r.user);
          }
        }
      }
    } catch {
      failed += users.length - revoked.length - failed;
      lost = true;
    } finally {
      setFixBusy(false);
    }

    if (revoked.length > 0) {
      const gone = new Set(revoked);
      // As above: nobody has it any more, so somebody who has is news.
      if (app.users.every((u) => gone.has(u))) remember({ forget: [findingKey.app(app)] });
      setApps((prev) =>
        prev
          .map((a) =>
            a.clientId === app.clientId
              ? { ...a, users: a.users.filter((u) => !gone.has(u)) }
              : a
          )
          .filter((a) => a.users.length > 0)
      );
    }
    const name = app.name || app.clientId;
    if (failed > 0) {
      setFixError(
        `${revoked.length > 0 ? `Revoked for ${plural(revoked.length, "account")}. ` : ""}${
          lost
            ? `Not confirmed for ${plural(failed, "account")}. ${LOST_ANSWER}`
            : `${plural(failed, "account")} could not be revoked.`
        }${firstError ? ` ${firstError}` : ""}`
      );
      return;
    }
    setFix(null);
    setMessage({
      type: "success",
      text: single
        ? `Revoked ${name}'s access to ${users[0]}`
        : `Revoked ${name}'s access for ${plural(revoked.length, "account")}`,
    });
  };

  const testOwnKey = async () => {
    const pinnedTenantId = tenantId;
    setOwnKeyBusy(true);
    setOwnKeyError(null);
    try {
      const res = await tfetch(
        "/api/admin/security-check/own-key",
        { method: "POST" },
        pinnedTenantId
      );
      const result = await res.json();
      if (tenantIdRef.current !== pinnedTenantId) return;
      if (result.success) setOwnKey(result.data as OwnKeyResult);
      else setOwnKeyError(result.error || "The key could not be tested");
    } catch {
      if (tenantIdRef.current === pinnedTenantId) {
        setOwnKeyError("Could not reach the server.");
      }
    } finally {
      if (tenantIdRef.current === pinnedTenantId) setOwnKeyBusy(false);
    }
  };

  const confirmFix = () => {
    if (!fix) return;
    if (fix.type === "forwarding") return fixForwarding(fix.finding);
    if (fix.type === "app-user") return revokeApp(fix.app, [fix.user]);
    // Whoever still has it connected now, not when the dialog opened: a retry
    // after a partial failure must not re-send the accounts already done.
    const current = apps.find((a) => a.clientId === fix.app.clientId);
    return revokeApp(fix.app, current?.users ?? []);
  };

  // `twoStep` and `inactive` are kept in the order they are shown in: each
  // page is merged into place as it arrives, instead of everything found so
  // far being sorted again on every page.
  const inactiveShown = useMemo(
    () => inactive.filter((f) => isInactiveAt(f, threshold)),
    [inactive, threshold]
  );
  const appRows = useMemo(
    () => apps.map((app) => ({ app, access: accessOf(app.scopes) })),
    [apps]
  );

  const delegatedAll = useMemo(() => delegation?.clients ?? [], [delegation]);
  const domainsAll = useMemo(() => emailAuth?.domains ?? [], [emailAuth]);

  const rememberRef = useRef(remember);
  useEffect(() => {
    rememberRef.current = remember;
  });

  // Remember a scan that covered the whole tenant as the baseline for the next
  // one. Waits for the delegation request, which runs beside the account scan.
  useEffect(() => {
    if (!done || scanning || stopped !== null || delegationLoading || emailAuthLoading) {
      return;
    }
    const run = abortRef.current;
    if (!run || savedRunRef.current === run) return;
    savedRunRef.current = run;
    const keys = snapshotKeys({
      twoStep,
      inactive,
      forwarding,
      apps,
      delegated: delegatedAll,
      domains: domainsAll,
    });
    // An account that couldn't be read has no baseline: what is found there
    // next time may have been there all along, so it can't be called new. The
    // accounts are remembered with the scan.
    const { unread } = progressRef.current ?? { unread: { forwarding: [], apps: [] } };
    for (const user of unread.forwarding) keys.push(`${UNREAD_KEY.forwarding}${user}`);
    for (const user of unread.apps) keys.push(`${UNREAD_KEY.apps}${user}`);
    if (keys.length > SNAPSHOT_MAX_KEYS) return;
    const covered: CheckName[] = ["twoStep", "inactive", "forwarding", "apps"];
    if (delegation && !delegation.truncated) covered.push("delegation");
    // Only a run where every lookup was answered is a baseline: a record
    // that could not be looked up then must not look new when it can be.
    if (emailAuth && !domainsAll.some(emailAuthIncomplete)) covered.push("emailAuth");
    rememberRef.current({ completedAt: new Date().toISOString(), keys, covered });
  }, [
    done,
    scanning,
    stopped,
    delegationLoading,
    delegation,
    delegatedAll,
    emailAuthLoading,
    emailAuth,
    domainsAll,
    twoStep,
    inactive,
    forwarding,
    apps,
  ]);

  // What is new since the previous scan, for the checks that scan actually
  // covered. Rebuilt only when the baseline or the threshold changes, so the
  // counts below can be remembered between renders.
  const marks = useMemo(() => {
    const isNew = (check: CheckName, key: string) =>
      baseline !== null && baseline.covered.has(check) && !baseline.keys.has(key);
    // Not new where the previous scan couldn't look.
    const unreadBefore = (check: "forwarding" | "apps", user: string) =>
      baseline !== null && baseline.keys.has(`${UNREAD_KEY[check]}${user}`);
    return {
      // Found where the last scan couldn't look: nobody can say.
      forwardingMaybe: (f: ForwardingFinding) =>
        isNew("forwarding", findingKey.forwarding(f)) && unreadBefore("forwarding", f.user),
      appMaybe: (app: AppGrant) =>
        isNew("apps", findingKey.app(app)) && app.users.every((u) => unreadBefore("apps", u)),
      twoStep: (f: TwoStepFinding) => isNew("twoStep", findingKey.twoStep(f)),
      inactive: (f: InactiveFinding) => isNew("inactive", findingKey.inactive(f, threshold)),
      forwarding: (f: ForwardingFinding) =>
        isNew("forwarding", findingKey.forwarding(f)) && !unreadBefore("forwarding", f.user),
      app: (app: AppGrant) =>
        isNew("apps", findingKey.app(app)) && app.users.some((u) => !unreadBefore("apps", u)),
      client: (client: DelegatedClient) => isNew("delegation", findingKey.delegation(client)),
      domain: (d: DomainEmailAuth) => emailAuthKeys(d).some((key) => isNew("emailAuth", key)),
    };
  }, [baseline, threshold]);
  const {
    twoStep: newTwoStep,
    inactive: newInactive,
    forwarding: newForwarding,
    app: newApp,
    client: newClient,
    domain: newDomain,
  } = marks;

  // Each list is counted once per change to it. These ran as a dozen separate
  // passes over every finding on every render, including renders (a tile
  // click, a dialog opening) that changed none of them.
  const twoStepStats = useMemo(() => {
    let admins = 0;
    let fresh = 0;
    for (const f of twoStep) {
      if (f.admin) admins++;
      if (marks.twoStep(f)) fresh++;
    }
    return { admins, fresh };
  }, [twoStep, marks]);
  const freshInactive = useMemo(() => {
    let fresh = 0;
    for (const f of inactiveShown) if (marks.inactive(f)) fresh++;
    return fresh;
  }, [inactiveShown, marks]);
  const forwardingStats = useMemo(() => {
    const mailboxes = new Set<string>();
    const freshMailboxes = new Set<string>();
    let hidden = 0;
    let maybe = 0;
    for (const f of forwarding) {
      mailboxes.add(f.user);
      if (f.hidesOriginal) hidden++;
      if (marks.forwarding(f)) freshMailboxes.add(f.user);
      else if (marks.forwardingMaybe(f)) maybe++;
    }
    return { mailboxes: mailboxes.size, hidden, fresh: freshMailboxes.size, maybe };
  }, [forwarding, marks]);
  const appStats = useMemo(() => {
    let broad = 0;
    let freshBroad = 0;
    let anyNew = false;
    let maybe = 0;
    for (const row of appRows) {
      const fresh = marks.app(row.app);
      if (fresh) anyNew = true;
      else if (marks.appMaybe(row.app)) maybe++;
      if (row.access.level === "high") {
        broad++;
        if (fresh) freshBroad++;
      }
    }
    return { broad, freshBroad, anyNew, maybe };
  }, [appRows, marks]);

  const adminsWithoutTwoStep = twoStepStats.admins;
  const forwardingMailboxes = forwardingStats.mailboxes;
  const hiddenForwards = forwardingStats.hidden;
  const broadApps = appStats.broad;
  const delegationToReview = delegatedAll.filter(delegationNeedsReview).length;

  // The lists as shown: everything, or only what the last scan didn't have.
  const twoStepList = useMemo(
    () => (onlyNew ? twoStep.filter(marks.twoStep) : twoStep),
    [onlyNew, twoStep, marks]
  );
  const inactiveList = useMemo(
    () => (onlyNew ? inactiveShown.filter(marks.inactive) : inactiveShown),
    [onlyNew, inactiveShown, marks]
  );
  const forwardingList = useMemo(
    () =>
      onlyNew
        ? forwarding.filter((f) => marks.forwarding(f) || marks.forwardingMaybe(f))
        : forwarding,
    [onlyNew, forwarding, marks]
  );
  const appList = useMemo(
    () =>
      onlyNew ? appRows.filter((r) => marks.app(r.app) || marks.appMaybe(r.app)) : appRows,
    [onlyNew, appRows, marks]
  );
  const delegatedClients = onlyNew ? delegatedAll.filter(newClient) : delegatedAll;
  const domainList = onlyNew ? domainsAll.filter(newDomain) : domainsAll;
  const domainsToReview = domainsAll.filter(emailAuthNeedsReview).length;
  const domainsUnchecked = domainsAll.filter(emailAuthIncomplete).length;
  const domainsBroken = domainsAll.some((d) =>
    [d.spf, d.dkim, d.dmarc].some((c) => c.verdict === "bad")
  );
  const freshCount = {
    twoStep: twoStepStats.fresh,
    inactive: freshInactive,
    forwarding: forwardingStats.fresh,
    apps: appStats.freshBroad,
    delegation: delegatedAll.filter((c) => delegationNeedsReview(c) && newClient(c)).length,
    emailAuth: domainsAll.filter((d) => emailAuthNeedsReview(d) && newDomain(d)).length,
  };
  const anythingNew =
    twoStepStats.fresh > 0 ||
    freshInactive > 0 ||
    forwardingStats.fresh > 0 ||
    appStats.anyNew ||
    delegatedAll.some(newClient) ||
    domainsAll.some(newDomain);
  // Findings on accounts the last scan could not read.
  const maybeNew = forwardingStats.maybe + appStats.maybe;
  // Checks with something to show that the last scan has nothing to hold it
  // against: silence about them would read as "nothing new".
  const uncompared = baseline
    ? (
        [
          ["twoStep", twoStep.length],
          ["inactive", inactiveShown.length],
          ["forwarding", forwarding.length],
          ["apps", apps.length],
          ["delegation", delegatedAll.length],
          ["emailAuth", domainsToReview],
        ] as Array<[CheckId, number]>
      )
        .filter(([check, found]) => found > 0 && !baseline.covered.has(check))
        .map(([check]) => check)
    : [];
  const hasResults = totals !== null;
  const partial = stopped !== null;

  /**
   * "Nothing found" is a claim about the whole tenant. It is only made when the
   * scan finished and every account that check depends on could be read.
   */
  const statusFor = (
    findings: number,
    severity: "warning" | "critical",
    unread: number
  ): Status => {
    if (!hasResults) return "idle";
    if (findings > 0) return severity;
    if (scanning) return "running";
    if (partial || unread > 0) return "incomplete";
    return "good";
  };

  const status: Record<CheckId, Status> = {
    twoStep: statusFor(twoStep.length, adminsWithoutTwoStep > 0 ? "critical" : "warning", 0),
    inactive: statusFor(inactiveShown.length, "warning", 0),
    forwarding: statusFor(
      forwarding.length,
      hiddenForwards > 0 ? "critical" : "warning",
      totals?.mailboxErrors ?? 0
    ),
    apps: statusFor(broadApps, "warning", totals?.appErrors ?? 0),
    // Never "Nothing found": the log only reaches back six months, so an empty
    // answer is not evidence that no app holds delegation.
    delegation: !hasResults
      ? "idle"
      : delegationLoading
        ? "running"
        : !delegation
          ? "incomplete"
          : delegationToReview > 0
            ? "warning"
            : "quiet",
    // DNS answers are complete answers, so this check can say "Nothing found",
    // but only when every lookup for every domain was actually answered.
    emailAuth: !hasResults
      ? "idle"
      : emailAuthLoading
        ? "running"
        : !emailAuth
          ? "incomplete"
          : domainsToReview > 0
            ? domainsBroken
              ? "critical"
              : "warning"
            : domainsUnchecked > 0
              ? "incomplete"
              : "good",
  };

  const progressLine = () => {
    if (!totals) return "";
    const parts = [plural(totals.activeAccounts, "active account") + " checked"];
    if (totals.skippedSuspended > 0) {
      parts.push(`${totals.skippedSuspended.toLocaleString()} suspended or archived skipped`);
    }
    const state = scanning
      ? "Checking…"
      : stopped === "cancelled"
        ? "Cancelled: results cover only part of the tenant."
        : stopped === "failed"
          ? "Stopped early: results cover only part of the tenant."
          : done
            ? "Complete."
            : "";
    return `${state} ${parts.join(" · ")}`.trim();
  };

  const exportCsv = () => {
    const gaps = [
      stopped === "cancelled"
        ? "The scan was cancelled, so it covers only part of the tenant."
        : stopped === "failed"
          ? "The scan stopped early, so it covers only part of the tenant."
          : scanning
            ? "Exported while the scan was still running."
            : "",
      (totals?.mailboxErrors ?? 0) > 0
        ? `${plural(totals?.mailboxErrors ?? 0, "mailbox", "mailboxes")} could not be read.`
        : "",
      (totals?.appErrors ?? 0) > 0
        ? `The app lists of ${plural(totals?.appErrors ?? 0, "account")} could not be read.`
        : "",
      !delegation
        ? `Domain-wide delegation was not checked${delegationError ? `: ${delegationError}` : "."}`
        : delegation.truncated
          ? "The admin log held more changes to domain-wide delegation than were read."
          : "",
      !emailAuth
        ? `The domains' SPF, DKIM and DMARC records were not checked${emailAuthError ? `: ${emailAuthError}` : "."}`
        : domainsUnchecked > 0
          ? `The records of ${plural(domainsUnchecked, "domain")} could not all be looked up.`
          : "",
    ].filter(Boolean);
    downloadCsv(
      `security-check-${new Date().toISOString().slice(0, 10)}.csv`,
      csvRows(
        twoStep,
        inactiveShown,
        forwarding,
        apps,
        delegatedAll,
        domainsAll,
        gaps.length > 0 ? gaps.join(" ") : null
      )
    );
  };

  const select = (id: CheckId) => {
    setSelected(id);
    setRowLimit(ROW_LIMIT);
    setOpenApp(null);
    setOpenClient(null);
    setOpenDomain(null);
  };

  const limited = <T,>(rows: T[]): T[] =>
    rows.length > rowLimit ? rows.slice(0, rowLimit) : rows;
  // A list of a few hundred opens in full, as before. A longer one opens a
  // thousand rows at a time: tens of thousands of rows at once is more than
  // a browser lays out comfortably, and the CSV export has them all.
  const more = (count: number) => {
    if (count <= rowLimit) return null;
    const hidden = count - rowLimit;
    return (
      <Button
        variant="outline"
        size="sm"
        className="w-full"
        onClick={() => setRowLimit((n) => n + ROW_STEP)}
      >
        {hidden <= ROW_STEP
          ? `Show all ${count.toLocaleString()}`
          : `Show ${ROW_STEP.toLocaleString()} more (${hidden.toLocaleString()} not shown)`}
      </Button>
    );
  };

  // "Nothing found" is only the clean result when everything was read. A
  // panel whose accounts could not all be read says so instead, however the
  // scan ended.
  // The app lists do not cover the whole tenant: a scan cut short, or
  // accounts whose apps could not be read.
  const appsIncomplete = partial || (totals?.appErrors ?? 0) > 0;

  const nothingNew = uncompared.includes(selected)
    ? "The last scan did not cover this in full, so there is no telling what is new here."
    : "Nothing new here since the last scan.";

  const emptyText = (clean: string, unread?: { count: number; what: string }) => {
    if (!hasResults) return "Run the check to see results.";
    if (scanning) return "Nothing found yet…";
    const notRead =
      unread && unread.count > 0
        ? ` ${unread.what} could not be read, so this is not a clean result: see "Some accounts couldn't be read" below.`
        : "";
    if (onlyNew) return `${nothingNew}${notRead}`;
    if (partial) return `Nothing found in the part of the tenant that was checked.${notRead}`;
    return notRead ? `Nothing found in what could be read.${notRead}` : clean;
  };

  const anythingFound =
    twoStep.length +
      inactive.length +
      forwarding.length +
      apps.length +
      delegatedAll.length +
      domainsToReview >
    0;
  const unreadTotal = (totals?.mailboxErrors ?? 0) + (totals?.appErrors ?? 0);
  // Stopped with accounts still to check, and some already checked.
  const canGoOn = partial && (totals?.accounts ?? 0) > 0;

  return (
    <>
      <PageHeader
        title="Security Check"
        description="A scan of the tenant for the things that most often lead to trouble: it only reads, and a fix always asks first."
        actions={
          <>
            <Button
              variant="outline"
              onClick={exportCsv}
              disabled={scanning || !anythingFound}
            >
              <Download />
              Export CSV
            </Button>
            {scanning ? (
              <Button variant="outline" onClick={cancelCheck}>
                <X />
                Cancel
              </Button>
            ) : (
              <>
                {canGoOn && (
                  <Button onClick={() => void runCheck(true)}>
                    <PlayCircle />
                    Check the rest
                  </Button>
                )}
                <Button
                  variant={canGoOn ? "outline" : "default"}
                  onClick={() => void runCheck()}
                >
                  <ShieldCheck />
                  {hasResults ? "Run again" : "Run check"}
                </Button>
              </>
            )}
          </>
        }
      />

      <PageBody>
        <FeedbackAlert message={message} />

        <div className="space-y-4">
          {totals && (
            <div
              className="flex items-center gap-2 text-sm text-muted-foreground"
              role="status"
            >
              {scanning && <Loader2 className="size-4 animate-spin" />}
              <span>{progressLine()}</span>
            </div>
          )}
          {scanning && waiting && (
            <p className="text-xs text-warning-fg" role="status">
              {waiting}
            </p>
          )}

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">
            <Tile
              icon={KeyRound}
              label="No 2-Step Verification"
              value={hasResults ? twoStep.length.toLocaleString() : "–"}
              note={
                !hasResults
                  ? "Accounts protected by a password alone"
                  : adminsWithoutTwoStep > 0
                    ? `including ${plural(adminsWithoutTwoStep, "administrator")}`
                    : `of ${plural(totals.activeAccounts, "active account")}`
              }
              status={status.twoStep}
              fresh={freshCount.twoStep}
              selected={selected === "twoStep"}
              onSelect={() => select("twoStep")}
            />
            <Tile
              icon={Clock}
              label="Inactive accounts"
              value={hasResults ? inactiveShown.length.toLocaleString() : "–"}
              note={`No sign-in for ${threshold} days or more`}
              status={status.inactive}
              fresh={freshCount.inactive}
              selected={selected === "inactive"}
              onSelect={() => select("inactive")}
            />
            <Tile
              icon={Forward}
              label="Mail forwarded outside"
              value={hasResults ? forwardingMailboxes.toLocaleString() : "–"}
              note={
                !hasResults
                  ? "Mailboxes sending mail to outside addresses"
                  : hiddenForwards > 0
                    ? `${plural(hiddenForwards, "forward")} hiding the original`
                    : `of ${plural(totals.mailboxesChecked, "mailbox", "mailboxes")} read`
              }
              status={status.forwarding}
              fresh={freshCount.forwarding}
              selected={selected === "forwarding"}
              onSelect={() => select("forwarding")}
            />
            <Tile
              icon={Plug}
              label="Apps with broad access"
              value={hasResults ? broadApps.toLocaleString() : "–"}
              note={
                !hasResults
                  ? "Outside apps that can read mail or files"
                  : `of ${plural(apps.length, "connected app")}`
              }
              status={status.apps}
              fresh={freshCount.apps}
              selected={selected === "apps"}
              onSelect={() => select("apps")}
            />
            <Tile
              icon={Waypoints}
              label="Domain-wide delegation"
              value={hasResults && delegation ? delegationToReview.toLocaleString() : "–"}
              note={
                !hasResults
                  ? "Apps allowed to act as any user"
                  : delegationError
                    ? "The admin log couldn't be read"
                    : "Granted or changed in the last 6 months"
              }
              status={status.delegation}
              fresh={freshCount.delegation}
              selected={selected === "delegation"}
              onSelect={() => select("delegation")}
            />
            <Tile
              icon={MailCheck}
              label="Email spoofing protection"
              value={hasResults && emailAuth ? domainsToReview.toLocaleString() : "–"}
              note={
                !hasResults
                  ? "Domains missing SPF, DKIM or DMARC"
                  : emailAuthError
                    ? "The domains couldn't be checked"
                    : `of ${plural(domainsAll.length, "domain")}`
              }
              status={status.emailAuth}
              fresh={freshCount.emailAuth}
              selected={selected === "emailAuth"}
              onSelect={() => select("emailAuth")}
            />
          </div>

          {hasResults && (baseline || (done && !partial)) && (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-xs text-muted-foreground">
              {baseline ? (
                <>
                  <span>
                    Compared with the scan on {formatDate(baseline.completedAt)}:{" "}
                    {anythingNew
                      ? "what it didn't have is marked new."
                      : maybeNew > 0
                        ? "nothing that is certainly new."
                        : scanning
                          ? "nothing new so far."
                          : "nothing new."}
                    {maybeNew > 0 &&
                      ` ${plural(maybeNew, "finding")} may be: that scan couldn't read the ${maybeNew === 1 ? "account" : "accounts"} in question.`}
                    {uncompared.length > 0 &&
                      ` Not compared: ${uncompared.map((c) => CHECK_NAME[c]).join(", ")}, which that scan did not cover in full.`}
                  </span>
                  {(anythingNew || maybeNew > 0 || onlyNew) && (
                    <Button
                      size="xs"
                      variant={onlyNew ? "default" : "outline"}
                      aria-pressed={onlyNew}
                      onClick={() => {
                        setOnlyNew((v) => !v);
                        setRowLimit(ROW_LIMIT);
                      }}
                    >
                      Only show what&apos;s new
                    </Button>
                  )}
                </>
              ) : (
                <span>
                  {baselineError
                    ? `The last scan could not be read, so nothing is marked as new. ${baselineError}`
                    : "First scan on this install. The next one will mark what has changed since today."}
                </span>
              )}
            </div>
          )}
        </div>

        <Card>
          {selected === "twoStep" && (
            <>
              <CardHeader>
                <CardTitle className="flex items-center gap-2">
                  <KeyRound />
                  Accounts without 2-Step Verification
                </CardTitle>
                <CardDescription className="space-y-2">
                  <p>
                    A password is all that protects these accounts, so a guessed
                    or stolen one is enough to get in.
                  </p>
                  <p>
                    If people sign in through another identity provider, Google
                    reports everyone as not enrolled, so this list tells you
                    nothing.
                  </p>
                  <MoreInfo label="About this check">
                    <p>
                      Administrators matter most. To require a second step, use
                      the Admin console: Security → Authentication → 2-Step
                      Verification.
                    </p>
                    <p>
                      With another identity provider (Okta, Microsoft Entra ID
                      and the like), the second step happens there, which is why
                      Google shows everyone as not enrolled.
                    </p>
                  </MoreInfo>
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-3">
                {twoStepList.length === 0 ? (
                  <EmptyState>
                    {emptyText("Every active account is enrolled in 2-Step Verification.")}
                  </EmptyState>
                ) : (
                  <>
                    {limited(twoStepList).map((f) => (
                      <div
                        key={f.user}
                        className="flex items-center justify-between gap-3 rounded-lg border bg-muted/30 p-3"
                      >
                        <div className="min-w-0">
                          <Person name={f.name} user={f.user} />
                          {f.orgUnitPath !== "/" && (
                            <p className="text-xs text-muted-foreground">
                              Organisational unit {f.orgUnitPath}
                            </p>
                          )}
                        </div>
                        <div className="flex shrink-0 items-center gap-2">
                          {newTwoStep(f) && <Badge variant="accent">new</Badge>}
                          {f.admin && <Badge variant="destructive">administrator</Badge>}
                        </div>
                      </div>
                    ))}
                    {more(twoStepList.length)}
                  </>
                )}
              </CardContent>
            </>
          )}

          {selected === "inactive" && (
            <>
              <CardHeader>
                <CardTitle className="flex items-center gap-2">
                  <Clock />
                  Inactive accounts
                </CardTitle>
                <CardDescription className="space-y-2">
                  <p>
                    Accounts that are still active but that nobody has signed in
                    to.
                  </p>
                  <p>
                    A shared or service mailbox that is only reached through
                    delegation or a mail client can look idle while still in
                    use, so check before suspending.
                  </p>
                  <MoreInfo label="About this check">
                    <p>
                      An unused account keeps its password and its licence, and
                      nobody would notice it being used. If the person has left,{" "}
                      <Link
                        href={forTenant("/offboarding", tenantId)}
                        target="_blank"
                        className="underline underline-offset-2"
                      >
                        Offboarding
                      </Link>{" "}
                      closes the account down properly.
                    </p>
                    <p>This goes by the last sign-in Google recorded.</p>
                  </MoreInfo>
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-3">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-xs text-muted-foreground">No sign-in for at least</span>
                  {INACTIVE_THRESHOLDS.map((days) => (
                    <Button
                      key={days}
                      size="xs"
                      variant={threshold === days ? "default" : "outline"}
                      aria-pressed={threshold === days}
                      onClick={() => {
                        setThreshold(days);
                        setRowLimit(ROW_LIMIT);
                      }}
                    >
                      {days === 365 ? "1 year" : `${days} days`}
                    </Button>
                  ))}
                </div>
                {inactiveList.length === 0 ? (
                  <EmptyState>
                    {emptyText(
                      `Every active account has been signed in to within the last ${threshold} days.`
                    )}
                  </EmptyState>
                ) : (
                  <>
                    {limited(inactiveList).map((f) => (
                      <div
                        key={f.user}
                        className="flex items-center justify-between gap-3 rounded-lg border bg-muted/30 p-3"
                      >
                        <div className="min-w-0">
                          <Person name={f.name} user={f.user} />
                          <p className="text-xs text-muted-foreground">
                            {f.lastLoginTime
                              ? `Last signed in ${formatDate(f.lastLoginTime)}`
                              : f.creationTime
                                ? `Never signed in · created ${formatDate(f.creationTime)}`
                                : "Never signed in · creation date unknown"}
                            {f.idleDays !== null && (
                              <>
                                {" · "}
                                <span className="font-medium text-foreground">
                                  {formatIdle(f.idleDays)}
                                </span>
                              </>
                            )}
                          </p>
                        </div>
                        <div className="flex shrink-0 items-center gap-2">
                          {newInactive(f) && <Badge variant="accent">new</Badge>}
                          {f.admin && <Badge variant="warning">administrator</Badge>}
                          {/* A new tab: a big tenant's results took a while to
                              gather, and leaving this page drops them. */}
                          <Link
                            href={forTenant(`/offboarding?user=${encodeURIComponent(f.user)}`, tenantId)}
                            target="_blank"
                            className={buttonVariants({ variant: "outline", size: "sm" })}
                          >
                            Offboard…
                          </Link>
                        </div>
                      </div>
                    ))}
                    {more(inactiveList.length)}
                  </>
                )}
              </CardContent>
            </>
          )}

          {selected === "forwarding" && (
            <>
              <CardHeader>
                <CardTitle className="flex items-center gap-2">
                  <Forward />
                  Mail forwarded outside the organisation
                </CardTitle>
                <CardDescription className="space-y-2">
                  <p>
                    Mailboxes that send incoming mail to an address outside your
                    verified domains, through the mailbox&apos;s forwarding
                    setting or through a filter.
                  </p>
                  {totals && totals.internalForwards > 0 && (
                    <p>
                      {`${plural(totals.internalForwards, "forward")} to addresses inside the organisation ${
                        totals.internalForwards === 1 ? "is" : "are"
                      } not listed.`}
                    </p>
                  )}
                  <MoreInfo label="About this check">
                    <p>
                      Sometimes forwarding is deliberate. It is also the first
                      thing an intruder sets up after getting into a mailbox,
                      usually with the original deleted so the owner never sees
                      it.
                    </p>
                    <p>
                      Ask the owner about anything you don&apos;t recognise.{" "}
                      <Link
                        href={forTenant("/audit", tenantId)}
                        target="_blank"
                        className="underline underline-offset-2"
                      >
                        User Audit
                      </Link>{" "}
                      shows everything else that has access to a mailbox.
                    </p>
                  </MoreInfo>
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-3">
                {forwardingList.length === 0 ? (
                  <EmptyState>
                    {emptyText("No mailbox forwards mail outside the organisation.", {
                      count: totals?.mailboxErrors ?? 0,
                      what: plural(totals?.mailboxErrors ?? 0, "mailbox", "mailboxes"),
                    })}
                  </EmptyState>
                ) : (
                  <>
                    {limited(forwardingList).map((f, i) => (
                      <div
                        key={`${f.user}|${f.kind}|${f.target}|${i}`}
                        className="flex items-start justify-between gap-3 rounded-lg border bg-muted/30 p-3"
                      >
                        <div className="min-w-0 space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <Person name={f.name} user={f.user} />
                            <Badge variant="outline">
                              {f.kind === "auto-forward" ? "all mail" : "filter"}
                            </Badge>
                            {f.hidesOriginal && (
                              <Badge variant="destructive">hides the original</Badge>
                            )}
                            {newForwarding(f) && <Badge variant="accent">new</Badge>}
                            {marks.forwardingMaybe(f) && <Badge variant="outline">may be new</Badge>}
                          </div>
                          <p className="text-sm">
                            <span className="text-muted-foreground">to </span>
                            <span className="font-medium break-all">{f.target}</span>
                          </p>
                          <p className="text-xs text-muted-foreground break-words">{f.detail}</p>
                        </div>
                        {(f.kind === "auto-forward" || f.filterId) && (
                          <Button
                            variant="outline"
                            size="sm"
                            className="shrink-0"
                            disabled={scanning}
                            onClick={() => openFix({ type: "forwarding", finding: f })}
                          >
                            {f.kind === "auto-forward" ? "Turn off…" : "Delete filter…"}
                          </Button>
                        )}
                      </div>
                    ))}
                    {more(forwardingList.length)}
                  </>
                )}
              </CardContent>
            </>
          )}

          {selected === "apps" && (
            <>
              <CardHeader>
                <CardTitle className="flex items-center gap-2">
                  <Plug />
                  Connected apps
                </CardTitle>
                <CardDescription className="space-y-2">
                  <p>Apps that people have let into their Google account.</p>
                  <p>
                    Names are whatever the app calls itself and are not
                    verified: the client ID is what identifies it.
                  </p>
                  <MoreInfo label="About this check">
                    <p>
                      <span className="font-medium text-foreground">Broad access</span>{" "}
                      means the app can read mail, every file in Drive, or admin
                      settings: worth knowing who made each one and why it needs
                      that. To block an app for everyone, use the Admin console:
                      Security → Access and data control → API controls.
                    </p>
                    <p>
                      Google&apos;s own apps (Chrome, and Android and iOS account
                      access) are listed too and normally hold broad access.
                    </p>
                  </MoreInfo>
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-3">
                {appList.length === 0 ? (
                  <EmptyState>
                    {emptyText("Nobody has connected an outside app.", {
                      count: totals?.appErrors ?? 0,
                      what: `The app lists of ${plural(totals?.appErrors ?? 0, "account")}`,
                    })}
                  </EmptyState>
                ) : (
                  <>
                    {limited(appList).map(({ app, access }) => {
                      const open = openApp === app.clientId;
                      return (
                        <div key={app.clientId} className="rounded-lg border bg-muted/30">
                          <button
                            type="button"
                            aria-expanded={open}
                            onClick={() => setOpenApp(open ? null : app.clientId)}
                            className="flex w-full items-start justify-between gap-3 p-3 text-left"
                          >
                            <div className="min-w-0 space-y-1.5">
                              <div className="flex flex-wrap items-center gap-2">
                                <p className="text-sm font-medium">
                                  {app.name || "(unnamed app)"}
                                </p>
                                <Badge variant={ACCESS[access.level].variant}>
                                  {ACCESS[access.level].label}
                                </Badge>
                                {app.anonymous && <Badge variant="warning">anonymous</Badge>}
                                {newApp(app) && <Badge variant="accent">new</Badge>}
                                {marks.appMaybe(app) && <Badge variant="outline">may be new</Badge>}
                              </div>
                              <p className="text-xs text-muted-foreground">
                                {access.areas.length > 0
                                  ? access.areas.map((a) => a.area).join(" · ")
                                  : "No permissions listed"}
                              </p>
                            </div>
                            <span className="flex shrink-0 items-center gap-2 text-xs text-muted-foreground">
                              {plural(app.users.length, "person", "people")}
                              <ChevronRight
                                aria-hidden
                                className={cn("size-4 transition-transform", open && "rotate-90")}
                              />
                            </span>
                          </button>
                          {open && (
                            <div className="space-y-3 border-t px-3 py-3 text-xs">
                              <div>
                                <p className="font-medium">Client ID</p>
                                <p className="font-mono text-muted-foreground break-all">
                                  {app.clientId}
                                </p>
                              </div>
                              <div>
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                  <p className="font-medium">Granted by</p>
                                  <Button
                                    variant="outline"
                                    size="xs"
                                    disabled={scanning}
                                    onClick={() => openFix({ type: "app-all", app })}
                                  >
                                    {app.users.length === 1
                                      ? "Revoke access…"
                                      : appsIncomplete
                                        ? `Revoke for the ${app.users.length.toLocaleString()} found…`
                                        : `Revoke for all ${app.users.length.toLocaleString()}…`}
                                  </Button>
                                </div>
                                <ul className="mt-1 text-muted-foreground">
                                  {app.users.slice(0, APP_USERS_SHOWN).map((user) => (
                                    <li
                                      key={user}
                                      className="flex items-center justify-between gap-2 py-0.5"
                                    >
                                      <span className="break-all">{user}</span>
                                      {app.users.length > 1 && (
                                        <button
                                          type="button"
                                          className="shrink-0 underline underline-offset-2 disabled:opacity-50"
                                          disabled={scanning}
                                          onClick={() => openFix({ type: "app-user", app, user })}
                                        >
                                          Revoke
                                        </button>
                                      )}
                                    </li>
                                  ))}
                                </ul>
                                {app.users.length > APP_USERS_SHOWN && (
                                  <p className="mt-1 text-muted-foreground">
                                    and {(app.users.length - APP_USERS_SHOWN).toLocaleString()} more
                                    (all in the CSV export)
                                  </p>
                                )}
                              </div>
                              <div>
                                <p className="font-medium">Permissions</p>
                                <ul className="font-mono text-muted-foreground">
                                  {app.scopes.map((scope) => (
                                    <li key={scope} className="break-all">
                                      {scope}
                                    </li>
                                  ))}
                                </ul>
                              </div>
                            </div>
                          )}
                        </div>
                      );
                    })}
                    {more(appList.length)}
                  </>
                )}
              </CardContent>
            </>
          )}
          {selected === "delegation" && (
            <>
              <CardHeader>
                <CardTitle className="flex items-center gap-2">
                  <Waypoints />
                  Domain-wide delegation
                </CardTitle>
                <CardDescription className="space-y-2">
                  <p>
                    Domain-wide delegation lets an app act as any user in the
                    organisation: read their mail, their files and their
                    calendar, with no password and no consent screen.
                  </p>
                  <p>
                    <span className="font-medium text-foreground">
                      This is not the full list.
                    </span>{" "}
                    It shows only delegation granted, changed or removed in the
                    last six months.
                  </p>
                  <MoreInfo label="About this check">
                    <p>
                      Whoever holds an app&apos;s key has the same reach as the
                      app, so every entry should be one you recognise and still
                      need.
                    </p>
                    <p>
                      Google keeps the full list in the Admin console (Security →
                      Access and data control → API controls → Manage Domain Wide
                      Delegation) and gives apps no way to read it. What is shown
                      here comes from the admin log. An app granted earlier and
                      untouched since will not appear, so check the list in the
                      Admin console as well.
                    </p>
                  </MoreInfo>
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-3">
                {!hasResults ? (
                  <EmptyState>Run the check to see results.</EmptyState>
                ) : delegationLoading ? (
                  <EmptyState>Reading the admin log…</EmptyState>
                ) : delegationError ? (
                  <Alert variant="warning">
                    <AlertTriangle />
                    <AlertTitle>The admin log could not be read.</AlertTitle>
                    <AlertDescription className="[&_p:not(:last-child)]:mb-1">
                      <p className="break-words">{delegationError}</p>
                      <p>
                        This check needs the service account to be granted the
                        reports permission (admin.reports.audit.readonly).{" "}
                        <Link href={forTenant("/tenants", tenantId)} target="_blank">
                          Tenants
                        </Link> → Check connection
                        shows whether it is.
                      </p>
                    </AlertDescription>
                  </Alert>
                ) : !delegation ? (
                  <EmptyState>
                    The check was stopped before the admin log was read.
                  </EmptyState>
                ) : delegatedClients.length === 0 ? (
                  <EmptyState>
                    {onlyNew
                      ? nothingNew
                      : "No delegation was granted, changed or removed in the last six months. That says nothing about older entries."}
                  </EmptyState>
                ) : (
                  <>
                    {limited(delegatedClients).map((client) => {
                      const open = openClient === client.clientId;
                      const access = summariseAccess(client.scopes);
                      const authorized = client.status === "authorized";
                      return (
                        <div key={client.clientId} className="rounded-lg border bg-muted/30">
                          <button
                            type="button"
                            aria-expanded={open}
                            onClick={() => setOpenClient(open ? null : client.clientId)}
                            className="flex w-full items-start justify-between gap-3 p-3 text-left"
                          >
                            <div className="min-w-0 space-y-1.5">
                              <div className="flex flex-wrap items-center gap-2">
                                <p className="font-mono text-sm font-medium break-all">
                                  {client.clientId}
                                </p>
                                {client.ownApp && <Badge variant="accent">Open Admin</Badge>}
                                {authorized ? (
                                  <Badge variant={ACCESS[access.level].variant}>
                                    {ACCESS[access.level].label}
                                  </Badge>
                                ) : (
                                  <Badge variant="outline">removed</Badge>
                                )}
                                {newClient(client) && <Badge variant="accent">new</Badge>}
                                {client.unusedScopes.length > 0 && (
                                  <Badge variant="warning">
                                    {`${plural(client.unusedScopes.length, "permission")} it doesn't use`}
                                  </Badge>
                                )}
                              </div>
                              <p className="text-xs text-muted-foreground">
                                {authorized ? "Granted" : "Removed"} by {client.lastActor} on{" "}
                                {formatDate(client.lastChange)}
                                {authorized && access.areas.length > 0
                                  ? ` · ${access.areas.map((a) => a.area).join(" · ")}`
                                  : ""}
                              </p>
                            </div>
                            <span className="flex shrink-0 items-center text-muted-foreground">
                              <ChevronRight
                                aria-hidden
                                className={cn("size-4 transition-transform", open && "rotate-90")}
                              />
                            </span>
                          </button>
                          {open && (
                            <div className="space-y-3 border-t px-3 py-3 text-xs">
                              {client.ownApp && (
                                <p className="text-muted-foreground">
                                  This is the service account Open Admin itself runs as.
                                  {client.unusedScopes.length > 0
                                    ? " The permissions marked unused can be removed from its entry in the Admin console without affecting anything here."
                                    : ""}
                                </p>
                              )}
                              <div>
                                <p className="font-medium">
                                  {authorized ? "Permissions" : "Permissions it had"}
                                </p>
                                {client.scopes.length === 0 ? (
                                  <p className="text-muted-foreground">Not recorded in the log</p>
                                ) : (
                                  <ul className="font-mono text-muted-foreground">
                                    {client.scopes.map((scope) => (
                                      <li key={scope} className="break-all">
                                        {scope}
                                        {client.unusedScopes.includes(scope) && (
                                          <span className="ml-2 font-sans font-medium text-warning-fg">
                                            unused
                                          </span>
                                        )}
                                      </li>
                                    ))}
                                  </ul>
                                )}
                              </div>
                              <div>
                                <p className="font-medium">Changes in the last six months</p>
                                <ul className="text-muted-foreground">
                                  {client.history.map((event, i) => (
                                    <li key={`${event.time}|${event.kind}|${i}`}>
                                      {formatDate(event.time)}:{" "}
                                      {event.kind === "authorize" ? "granted" : "removed"} by{" "}
                                      {event.actor}
                                    </li>
                                  ))}
                                </ul>
                              </div>
                            </div>
                          )}
                        </div>
                      );
                    })}
                    {more(delegatedClients.length)}
                    {delegation.truncated && (
                      <p className="text-xs text-muted-foreground">
                        The admin log held more changes than were read, so older
                        ones in this period may be missing.
                      </p>
                    )}
                  </>
                )}
                <div className="rounded-lg border border-dashed p-3 text-xs">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0 max-w-3xl space-y-1">
                      <p className="text-sm font-medium">Test Open Admin&apos;s own key</p>
                      <p className="text-muted-foreground">
                        Asks Google directly whether Open Admin&apos;s service
                        account has been given broad access it never uses.
                        Nothing is read or changed, but each request is recorded
                        in Google&apos;s logs as coming from this app.
                      </p>
                      <MoreInfo label="How the test works">
                        <p>
                          The admin log only reaches back six months, so this
                          looks at the key itself. It asks for a token for each
                          of full Gmail, sending mail, admin roles, Google Cloud
                          and Vault, and throws each one away.
                        </p>
                      </MoreInfo>
                    </div>
                    <Button
                      variant="outline"
                      size="sm"
                      className="shrink-0"
                      disabled={ownKeyBusy}
                      onClick={() => void testOwnKey()}
                    >
                      {ownKeyBusy && <Loader2 className="animate-spin" />}
                      {ownKey ? "Test again" : "Run the test"}
                    </Button>
                  </div>
                  {ownKeyError && (
                    <Alert variant="destructive" className="mt-3">
                      <XCircle />
                      <AlertDescription className="break-words">
                        {ownKeyError}
                      </AlertDescription>
                    </Alert>
                  )}
                  {ownKey && (
                    <ul className="mt-3 space-y-1.5">
                      {ownKey.probes.map((probe) => {
                        const v =
                          probe.granted === true
                            ? VERDICT.warn
                            : probe.granted === false
                              ? VERDICT.ok
                              : VERDICT.error;
                        const ProbeIcon = v.icon;
                        return (
                          <li key={probe.scope} className="grid grid-cols-[1rem_1fr] gap-x-2">
                            <ProbeIcon className={cn("mt-0.5 h-3.5 w-3.5", v.className)} />
                            <span>
                              <span className={cn("font-medium", v.className)}>
                                {probe.label}:{" "}
                                {probe.granted === true
                                  ? "granted, and not needed"
                                  : probe.granted === false
                                    ? "not granted"
                                    : "couldn't tell"}
                              </span>
                              <span className="block text-muted-foreground">
                                {probe.granted === true
                                  ? `Whoever holds this key could ${probe.meaning}. Remove ${probe.scope} from the app's entry in the Admin console.`
                                  : probe.granted === false
                                    ? `The key cannot ${probe.meaning}.`
                                    : probe.error}
                              </span>
                            </span>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>
              </CardContent>
            </>
          )}
          {selected === "emailAuth" && (
            <>
              <CardHeader>
                <CardTitle className="flex items-center gap-2">
                  <MailCheck />
                  Email spoofing protection
                </CardTitle>
                <CardDescription className="space-y-2">
                  <p>
                    Three public DNS records tell other mail systems which mail
                    really comes from you.
                  </p>
                  <MoreInfo label="About this check">
                    <p>
                      Without them anyone can send mail that appears to come from
                      your domain, and more of your own mail lands in spam. SPF
                      lists the servers allowed to send, DKIM lets receivers
                      check a signature on each message, and DMARC says what to
                      do with mail that fails both.
                    </p>
                    <p>
                      SPF and DMARC are records you add with whoever hosts your
                      DNS. DKIM is switched on in the Admin console (Apps →
                      Google Workspace → Gmail → Authenticate email), which also
                      gives you the record to publish. DKIM is looked for under
                      Google&apos;s default name only; one set up under another
                      name can&apos;t be found from outside.
                    </p>
                  </MoreInfo>
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-3">
                {!hasResults ? (
                  <EmptyState>Run the check to see results.</EmptyState>
                ) : emailAuthLoading ? (
                  <EmptyState>Looking up DNS records…</EmptyState>
                ) : emailAuthError ? (
                  <Alert variant="warning">
                    <AlertTriangle />
                    <AlertTitle>The domains could not be checked.</AlertTitle>
                    <AlertDescription className="break-words">
                      {emailAuthError}
                    </AlertDescription>
                  </Alert>
                ) : !emailAuth ? (
                  <EmptyState>
                    The check was stopped before the domains were looked up.
                  </EmptyState>
                ) : domainList.length === 0 ? (
                  <EmptyState>
                    {onlyNew
                      ? nothingNew
                      : "This tenant has no verified domains to check."}
                  </EmptyState>
                ) : (
                  <>
                    {limited(domainList).map((d) => {
                      const open = openDomain === d.domain;
                      return (
                        <div key={d.domain} className="rounded-lg border bg-muted/30 p-3">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex flex-wrap items-center gap-2">
                              <p className="text-sm font-medium break-all">{d.domain}</p>
                              {d.primary && <Badge variant="outline">primary</Badge>}
                              {newDomain(d) && <Badge variant="accent">new</Badge>}
                            </div>
                            <button
                              type="button"
                              aria-expanded={open}
                              className="text-xs text-muted-foreground underline underline-offset-2"
                              onClick={() => setOpenDomain(open ? null : d.domain)}
                            >
                              {open ? "Hide records" : "Show records"}
                            </button>
                          </div>
                          <dl className="mt-2 space-y-2">
                            {(
                              [
                                ["SPF", d.spf],
                                ["DKIM", d.dkim],
                                ["DMARC", d.dmarc],
                              ] as Array<[string, RecordCheck]>
                            ).map(([name, check]) => {
                              const v = VERDICT[check.verdict];
                              const VerdictIcon = v.icon;
                              return (
                                <div key={name} className="grid grid-cols-[4rem_1fr] gap-x-3 text-xs">
                                  <dt className="font-medium">{name}</dt>
                                  <dd className="min-w-0">
                                    <span
                                      className={cn(
                                        "flex items-center gap-1.5 font-medium",
                                        v.className
                                      )}
                                    >
                                      <VerdictIcon className="h-3.5 w-3.5 shrink-0" />
                                      {v.label}
                                    </span>
                                    <span className="mt-0.5 block text-muted-foreground">
                                      {check.summary}
                                    </span>
                                    {open && (
                                      <span className="mt-1 block font-mono text-muted-foreground break-all">
                                        {check.record ?? "(no single record to show)"}
                                      </span>
                                    )}
                                  </dd>
                                </div>
                              );
                            })}
                          </dl>
                        </div>
                      );
                    })}
                    {more(domainList.length)}
                  </>
                )}
              </CardContent>
            </>
          )}
        </Card>

        {totals && unreadTotal > 0 && (
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <AlertTriangle className="text-warning!" />
                Some accounts couldn&apos;t be read
              </CardTitle>
              <CardDescription>
                {[
                  totals.mailboxErrors > 0
                    ? `Forwarding settings for ${plural(totals.mailboxErrors, "mailbox", "mailboxes")}`
                    : null,
                  totals.appErrors > 0
                    ? `connected apps for ${plural(totals.appErrors, "account")}`
                    : null,
                ]
                  .filter(Boolean)
                  .join(" and ")}{" "}
                could not be read, so the results above don&apos;t cover them. If
                it is every account, the service account is probably missing a
                permission: check Setup.{" "}
                <button
                  type="button"
                  className="underline underline-offset-2"
                  onClick={() => setShowUnread((v) => !v)}
                >
                  {showUnread ? "Hide details" : "Show details"}
                </button>
              </CardDescription>
            </CardHeader>
            {showUnread && (
              <CardContent>
                <ul className="space-y-1 text-xs">
                  {[
                    ...mailboxErrors.map((e) => ({ ...e, what: "mailbox" })),
                    ...appErrors.map((e) => ({ ...e, what: "apps" })),
                  ].map((e, i) => (
                    <li key={`${e.what}|${e.user}|${i}`} className="flex flex-wrap gap-x-2">
                      <span className="font-medium">{e.user}</span>
                      <span className="text-muted-foreground">
                        {e.what}: {e.error}
                      </span>
                    </li>
                  ))}
                </ul>
                {unreadTotal > mailboxErrors.length + appErrors.length && (
                  <p className="mt-2 text-xs text-muted-foreground">
                    Showing the first {(mailboxErrors.length + appErrors.length).toLocaleString()}.
                  </p>
                )}
              </CardContent>
            )}
          </Card>
        )}

        {totals && totals.withoutMailbox > 0 && !scanning && (
          <p className="text-xs text-muted-foreground">
            {plural(totals.withoutMailbox, "active account")}{" "}
            {totals.withoutMailbox === 1 ? "has" : "have"} no Gmail mailbox, so
            there was no forwarding to check.
          </p>
        )}
      </PageBody>

      <ConfirmActionDialog
        open={!!fix}
        onOpenChange={(o) => {
          if (fixBusy) return;
          if (!o) {
            setFixError(null);
            setFix(null);
          }
        }}
        tenant={tenant ? { name: tenant.name, adminEmail: tenant.adminEmail } : null}
        severity="high"
        busy={fixBusy}
        error={fixError}
        onConfirm={() => void confirmFix()}
        {...(fix?.type === "forwarding"
          ? {
              title:
                fix.finding.kind === "filter"
                  ? "Delete forwarding filter"
                  : "Turn off forwarding",
              summary: `Mail arriving in ${fix.finding.user} will no longer be sent to ${fix.finding.target}.`,
              confirmPhrase: fix.finding.user,
              confirmLabel: fixError
                ? "Try again"
                : fix.finding.kind === "filter"
                  ? "Delete filter"
                  : "Turn off forwarding",
              changes: [
                { label: "Mailbox", after: fix.finding.user },
                {
                  label: fix.finding.kind === "filter" ? "Filter" : "Forwarding",
                  before: `to ${fix.finding.target}`,
                  after: fix.finding.kind === "filter" ? "deleted" : "off",
                  emphasis: true,
                },
              ],
              warnings:
                fix.finding.kind === "filter"
                  ? `The whole filter is deleted, including anything else it did (labels, archiving). ${fix.finding.detail}.`
                  : "Mail that has already been forwarded is not recalled.",
            }
          : fix?.type === "app-user"
            ? {
                title: "Revoke app access",
                summary: `${fix.app.name || "This app"} will lose its access to ${fix.user}'s account.`,
                confirmPhrase: fix.user,
                confirmLabel: fixError ? "Try again" : "Revoke access",
                changes: [
                  {
                    label: "App",
                    after: `${fix.app.name || "(unnamed app)"} · ${fix.app.clientId}`,
                  },
                  {
                    label: "Account",
                    before: fix.user,
                    after: "access revoked",
                    emphasis: true,
                  },
                ],
                warnings:
                  "They can connect the app again unless it is blocked in the Admin console (Security → Access and data control → API controls).",
              }
            : {
                // After a scan that didn't read every account, "everyone"
                // would be wrong: only the accounts it found are revoked.
                title: appsIncomplete
                  ? "Revoke app access for the accounts found"
                  : "Revoke app access for everyone",
                summary: appsIncomplete
                  ? `${fix?.app.name || "This app"} will lose its access to the accounts this scan found. The scan did not read every account, so others may still have it connected.`
                  : `${fix?.app.name || "This app"} will lose its access to every account that granted it.`,
                confirmPhrase: "REVOKE",
                confirmLabel: fixError
                  ? "Try again"
                  : appsIncomplete
                    ? "Revoke for these accounts"
                    : "Revoke for everyone",
                changes: [
                  {
                    label: "App",
                    after: `${fix?.app.name || "(unnamed app)"} · ${fix?.app.clientId ?? ""}`,
                  },
                  {
                    label: "Accounts",
                    before: plural(
                      apps.find((a) => a.clientId === fix?.app.clientId)?.users.length ?? 0,
                      "account"
                    ),
                    after: "access revoked",
                    emphasis: true,
                  },
                ],
                warnings:
                  "People can connect the app again unless it is blocked in the Admin console (Security → Access and data control → API controls).",
              })}
      />

    </>
  );
}
