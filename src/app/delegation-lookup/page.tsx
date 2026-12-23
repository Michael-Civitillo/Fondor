"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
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
import { PageBody, PageHeader } from "@/components/page-header";
import { EmptyState } from "@/components/empty-state";
import { MoreInfo } from "@/components/more-info";
import { FeedbackAlert, type Feedback } from "@/components/feedback-alert";
import { ConfirmActionDialog } from "@/components/confirm-action-dialog";
import { ReactivateAccountDialog } from "@/components/reactivate-account-dialog";
import {
  AlertTriangle,
  ChevronRight,
  Inbox,
  Loader2,
  PlayCircle,
  Search,
  Trash2,
  UserCheck,
  UserSearch,
  X,
} from "lucide-react";
import { askForStep, MAY_BE_DONE, sentence } from "@/lib/job-request";
import { useLeaveGuard } from "@/lib/use-leave-guard";
import { forTenant, tenantPinProblem, tfetch, useCurrentTenant } from "@/lib/tenant-client";
import { cn } from "@/lib/utils";

/** Mailboxes that couldn't be checked, listed by name; the rest are counted. */
const UNSCANNED_SHOWN = 500;

interface DelegateInfo {
  primaryEmail: string;
  fullName: string;
  suspended: boolean;
  aliases: string[];
}

interface Match {
  owner: string;
  ownerName: string;
  ownerSuspended: boolean;
  orgUnitPath: string;
  verificationStatus: string;
  delegateAddress: string;
}

interface PairHistory {
  owner: string;
  delegate: string;
  grantedAt: string | null;
  grantedBy: string | null;
  firstSeenAt: string | null;
}

interface Unscanned {
  owner: string;
  error: string;
}

/** Where a scan got to, for going on with it. */
interface Resume {
  target: string;
  pageToken: string;
  /**
   * Every address a grant to this person can name, from the first page. Sent
   * back on each continuation so the server looks the delegate up once per
   * scan, not once per page.
   */
  addresses: string[];
}

interface LookupPage {
  delegate: DelegateInfo | null;
  addresses: string[];
  matches: Match[];
  scannedUsers: number;
  skippedSuspended: number;
  unscanned: Unscanned[];
  nextPageToken: string | null;
}

interface Progress {
  scannedUsers: number;
  skippedSuspended: number;
}

/**
 * How the last scan ended. "failed" is a page that errored part-way: the
 * mailboxes after it were never checked, so the result is as incomplete as a
 * cancelled one and must say so after the error banner is gone.
 */
type ScanState = "idle" | "scanning" | "complete" | "cancelled" | "failed";

/**
 * Grant history is read once, after the scan: it walks the whole local audit
 * log, so asking per page of mailboxes repeated that walk for every page.
 */
type HistoryState = "idle" | "waiting" | "loading" | "done" | "failed";

// The history route takes up to 5,000 pairs per request.
const HISTORY_CHUNK = 2000;

/** Gmail's words for where a delegation stands, as the page shows them. */
const VERIFICATION: Record<
  string,
  { label: string; variant: "success" | "warning" | "destructive" }
> = {
  accepted: { label: "Accepted", variant: "success" },
  pending: { label: "Waiting for the delegate", variant: "warning" },
  rejected: { label: "Declined", variant: "destructive" },
  expired: { label: "Expired", variant: "destructive" },
};

/**
 * One mailbox can hold two grants for the same person (their primary address
 * and an alias), so a match is the pair, not the mailbox.
 */
const matchKey = (m: { owner: string; delegateAddress: string }) =>
  `${m.owner}|${m.delegateAddress}`;

function formatDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}

/** "today", "3 days", "2 months", "1 year 4 months" — how long since `iso`. */
function formatAge(iso: string, now = Date.now()): string {
  const ms = now - Date.parse(iso);
  if (Number.isNaN(ms) || ms < 0) return "today";
  const days = Math.floor(ms / 86_400_000);
  if (days === 0) return "today";
  if (days < 31) return `${days} day${days === 1 ? "" : "s"}`;
  const months = Math.floor(days / 30.44);
  if (months < 12) return `${months} month${months === 1 ? "" : "s"}`;
  const years = Math.floor(months / 12);
  const rest = months - years * 12;
  const y = `${years} year${years === 1 ? "" : "s"}`;
  return rest > 0 ? `${y} ${rest} month${rest === 1 ? "" : "s"}` : y;
}

/** Was `iso` within the last few hours? Used to word a same-day sighting. */
function isJustNow(iso: string, now = Date.now()): boolean {
  const ms = now - Date.parse(iso);
  return !Number.isNaN(ms) && ms < 6 * 60 * 60 * 1000;
}

const plural = (n: number, one: string, many: string) =>
  `${n.toLocaleString()} ${n === 1 ? one : many}`;

export default function DelegationLookup() {
  const { tenant, id: tenantId } = useCurrentTenant();
  const [delegate, setDelegate] = useState("");

  const [scanState, setScanState] = useState<ScanState>("idle");
  const [failReason, setFailReason] = useState<string | null>(null);
  const [progress, setProgress] = useState<Progress | null>(null);
  const [resume, setResume] = useState<Resume | null>(null);
  /** What the scan is waiting for before it tries again. */
  const [waiting, setWaiting] = useState<string | null>(null);
  const [delegateInfo, setDelegateInfo] = useState<DelegateInfo | null>(null);
  const [matches, setMatches] = useState<Match[]>([]);
  const [history, setHistory] = useState<Record<string, PairHistory>>({});
  const [historyState, setHistoryState] = useState<HistoryState>("idle");
  const [historyIncomplete, setHistoryIncomplete] = useState(false);
  const [unscanned, setUnscanned] = useState<Unscanned[]>([]);
  const [showUnscanned, setShowUnscanned] = useState(false);
  const [message, setMessage] = useState<Feedback | null>(null);

  // matchKey of the grant being removed.
  const [removing, setRemoving] = useState<string | null>(null);
  const [confirmRemoveTarget, setConfirmRemoveTarget] = useState<Match | null>(
    null
  );
  // A failed removal, shown inside its dialog; `suspendedUser` is set when
  // the server says the owner is suspended and offers to re-enable it.
  const [removeError, setRemoveError] = useState<{
    message: string;
    suspendedUser?: string;
  } | null>(null);
  const [reactivateUser, setReactivateUser] = useState<string | null>(null);

  const scanning = scanState === "scanning";

  // Cancel ends the scan, the request in flight included.
  const abortRef = useRef<AbortController | null>(null);
  const historyAbortRef = useRef<AbortController | null>(null);
  // Bumped by every new scan, a tenant switch and unmount. A scan, and the
  // history lookup that follows it, only write to the page while they are
  // still the latest run — so nothing from tenant A lands under tenant B.
  const runSeq = useRef(0);
  const tenantIdRef = useRef(tenantId);
  tenantIdRef.current = tenantId;

  // A list fetched for tenant A must never drive removals against tenant B:
  // stop any scan and clear results, dialogs included, when the tenant
  // changes. An open remove dialog would otherwise sit over the new tenant
  // with a target from the old one.
  useEffect(() => {
    runSeq.current++;
    abortRef.current?.abort();
    historyAbortRef.current?.abort();
    setScanState("idle");
    setFailReason(null);
    setProgress(null);
    setResume(null);
    setWaiting(null);
    setDelegateInfo(null);
    setMatches([]);
    setHistory({});
    setHistoryState("idle");
    setHistoryIncomplete(false);
    setUnscanned([]);
    setShowUnscanned(false);
    setMessage(null);
    setRemoving(null);
    setConfirmRemoveTarget(null);
    setRemoveError(null);
    setReactivateUser(null);
  }, [tenantId]);

  useEffect(() => {
    // The counter object, not its value: unmount must bump the live count.
    const seq = runSeq;
    return () => {
      seq.current++;
      abortRef.current?.abort();
      historyAbortRef.current?.abort();
    };
  }, []);

  /** Grant dates for everything the scan found, in one walk of the log. */
  const loadHistory = async (
    found: Match[],
    pinnedTenantId: string | null,
    runId: number
  ) => {
    const ac = new AbortController();
    historyAbortRef.current = ac;
    setHistoryState("loading");
    const pairs = found.map((m) => ({
      owner: m.owner,
      delegate: m.delegateAddress,
    }));
    try {
      let incomplete = false;
      const rows: PairHistory[] = [];
      for (let i = 0; i < pairs.length; i += HISTORY_CHUNK) {
        const res = await tfetch(
          "/api/admin/delegation-lookup/history",
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ pairs: pairs.slice(i, i + HISTORY_CHUNK) }),
            signal: ac.signal,
          },
          pinnedTenantId
        );
        const result = await res.json();
        if (runSeq.current !== runId) return;
        if (!result.success) {
          setHistoryState("failed");
          return;
        }
        rows.push(...(result.data.history as PairHistory[]));
        if (result.data.auditComplete === false) incomplete = true;
      }
      const next: Record<string, PairHistory> = {};
      for (const r of rows) {
        next[matchKey({ owner: r.owner, delegateAddress: r.delegate })] = r;
      }
      setHistory(next);
      setHistoryIncomplete(incomplete);
      setHistoryState("done");
    } catch {
      if (runSeq.current !== runId) return;
      setHistoryState("failed");
    }
  };

  useLeaveGuard(
    scanning
      ? "The lookup is still running. Leave this page and it stops, and what it found so far is lost?"
      : null
  );

  /** Look somebody up, or with `from` go on with a lookup that stopped. */
  const runLookup = async (from: Resume | null = null) => {
    const target = from?.target ?? delegate.trim();
    if (!target || scanning) return;
    // Not before the tenant list has loaded: a run with no tenant pinned
    // goes to whichever tenant the server has active.
    const pinProblem = tenantPinProblem(tenantId);
    if (pinProblem) {
      setMessage({ type: "error", text: pinProblem });
      return;
    }

    const runId = ++runSeq.current;
    const live = () => runSeq.current === runId;
    abortRef.current?.abort();
    historyAbortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;
    const pinnedTenantId = tenantId;

    setScanState("scanning");
    setFailReason(null);
    setMessage(null);
    setHistoryState("waiting");
    setHistoryIncomplete(false);
    if (!from) {
      setProgress({ scannedUsers: 0, skippedSuspended: 0 });
      setResume(null);
      setDelegateInfo(null);
      setMatches([]);
      setHistory({});
      setUnscanned([]);
      setShowUnscanned(false);
    }

    let next = from;
    const found: Match[] = from ? [...matches] : [];
    let failure: string | null = null;

    try {
      do {
        const at = next;
        const reply = await askForStep<LookupPage>(
          () =>
            at
              ? tfetch(
                  "/api/admin/delegation-lookup",
                  {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                      delegate: at.target,
                      pageToken: at.pageToken,
                      addresses: at.addresses,
                    }),
                    signal: ac.signal,
                  },
                  pinnedTenantId
                )
              : tfetch(
                  `/api/admin/delegation-lookup?${new URLSearchParams({ delegate: target })}`,
                  { signal: ac.signal },
                  pinnedTenantId
                ),
          { signal: ac.signal, onWait: (note) => live() && setWaiting(note) }
        );
        if (!live()) return;
        if (!reply.ok) {
          failure = sentence(reply.error);
          break;
        }

        const page = reply.data;
        if (page.delegate) setDelegateInfo(page.delegate);
        setProgress((p) => ({
          scannedUsers: (p?.scannedUsers ?? 0) + page.scannedUsers,
          skippedSuspended: (p?.skippedSuspended ?? 0) + page.skippedSuspended,
        }));
        if (page.matches.length > 0) {
          found.push(...page.matches);
          setMatches((prev) => [...prev, ...page.matches]);
        }
        if (page.unscanned.length > 0) {
          setUnscanned((prev) => [...prev, ...page.unscanned]);
        }
        next = page.nextPageToken
          ? { target, pageToken: page.nextPageToken, addresses: page.addresses }
          : null;
        setResume(next);
      } while (next);
    } catch {
      // Cancelled, or the tenant changed: nothing else ends up here.
    }
    if (!live()) return;
    setWaiting(null);
    setScanState(failure !== null ? "failed" : ac.signal.aborted ? "cancelled" : "complete");
    if (failure !== null) {
      setFailReason(failure);
      setMessage({ type: "error", text: failure });
    }

    // Local only (audit log + sightings file), so it runs for a cancelled or
    // stopped scan too: whatever was found gets its dates.
    if (found.length === 0) {
      setHistoryState("done");
      return;
    }
    await loadHistory(found, pinnedTenantId, runId);
  };

  const cancelLookup = () => abortRef.current?.abort();

  const removeDelegate = async (m: Match, reactivated?: string) => {
    if (!delegateInfo) return;
    const key = matchKey(m);
    const pinnedTenantId = tenantId;
    const delegateName = delegateInfo.primaryEmail;
    // It stays so when the rest fails, and may have to be suspended again.
    const wasReactivated = reactivated
      ? `${reactivated} was re-enabled, and is active now. `
      : "";
    setRemoving(key);
    setMessage(null);
    setRemoveError(null);
    try {
      const res = await tfetch(
        "/api/gws/email-delegation",
        {
          method: "DELETE",
          headers: { "Content-Type": "application/json" },
          // Name the address the mailbox actually stores — an alias grant
          // can't be deleted by the primary email.
          body: JSON.stringify({ user: m.owner, delegate: m.delegateAddress }),
        },
        pinnedTenantId
      );
      const result = await res.json();
      // The tenant changed while this was in flight: the page now shows
      // another tenant, so say nothing there about this one.
      if (tenantIdRef.current !== pinnedTenantId) return;
      if (result.success) {
        setConfirmRemoveTarget(null);
        setMatches((prev) => prev.filter((x) => matchKey(x) !== key));
        setMessage({
          type: "success",
          text: reactivated
            ? `Re-enabled ${reactivated} and removed ${delegateName}'s delegate access to ${m.owner}`
            : `Removed ${delegateName}'s delegate access to ${m.owner}`,
        });
      } else {
        // Stay in the dialog: that is where the operator is looking.
        setRemoveError({
          message: `${wasReactivated}${result.error || "Failed to remove delegate"}`,
          suspendedUser:
            typeof result.suspendedUser === "string" && result.suspendedUser
              ? result.suspendedUser
              : undefined,
        });
      }
    } catch {
      if (tenantIdRef.current !== pinnedTenantId) return;
      setRemoveError({ message: `${wasReactivated}${MAY_BE_DONE}` });
    } finally {
      if (tenantIdRef.current === pinnedTenantId) setRemoving(null);
    }
  };

  const renderSince = (m: Match) => {
    const h = history[matchKey(m)];
    if (!h) {
      const text =
        historyState === "waiting"
          ? "Grant date is looked up when the scan ends"
          : historyState === "loading"
            ? "Checking history…"
            : historyState === "failed"
              ? "History unavailable"
              : "Grant date unknown";
      return <p className="text-xs text-muted-foreground">{text}</p>;
    }
    if (h.grantedAt) {
      return (
        <p className="text-xs text-muted-foreground">
          Granted {formatDate(h.grantedAt)}
          {h.grantedBy ? ` by ${h.grantedBy}` : ""} ·{" "}
          <span className="font-medium text-foreground">
            {formatAge(h.grantedAt)}
          </span>
        </p>
      );
    }
    if (h.firstSeenAt) {
      if (isJustNow(h.firstSeenAt)) {
        return (
          <p className="text-xs text-muted-foreground">
            Grant date unknown · first noticed by Open Admin today
          </p>
        );
      }
      return (
        <p className="text-xs text-muted-foreground">
          Grant date unknown · existed at least{" "}
          <span className="font-medium text-foreground">
            {formatAge(h.firstSeenAt)}
          </span>{" "}
          (first seen {formatDate(h.firstSeenAt)})
        </p>
      );
    }
    return <p className="text-xs text-muted-foreground">Grant date unknown</p>;
  };

  const summaryLine = () => {
    if (!progress) return "";
    const parts = [
      `${plural(progress.scannedUsers, "mailbox", "mailboxes")} checked`,
    ];
    if (progress.skippedSuspended > 0) {
      parts.push(
        `${progress.skippedSuspended.toLocaleString()} suspended skipped (Google won't read a suspended mailbox)`
      );
    }
    if (unscanned.length > 0) {
      parts.push(`${unscanned.length.toLocaleString()} unreadable`);
    }
    const state =
      scanState === "scanning"
        ? "Scanning…"
        : scanState === "cancelled"
          ? "Cancelled: results are partial."
          : scanState === "failed"
            ? "Stopped early: the scan did not finish, so results are incomplete."
            : scanState === "complete"
              ? unscanned.length > 0
                ? `Finished, but ${plural(unscanned.length, "mailbox", "mailboxes")} couldn't be checked.`
                : "Complete."
              : "";
    return `${state} ${parts.join(" · ")}`.trim();
  };

  const emptyText = () => {
    switch (scanState) {
      case "scanning":
        return "Nothing found yet…";
      case "complete":
        if (unscanned.length === 0) return "No mailboxes are delegated to this user.";
        return `None of the ${plural(progress?.scannedUsers ?? 0, "mailbox", "mailboxes")} checked are delegated to this user. ${plural(unscanned.length, "mailbox", "mailboxes")} couldn't be checked, so delegation there is unknown.`;
      case "cancelled":
        return "No delegated mailboxes found before the scan was cancelled.";
      case "failed":
        return "No delegated mailboxes found before the scan stopped. The rest of the tenant was not checked.";
      default:
        return "Search for a person to see the mailboxes they can access.";
    }
  };

  const countSuffix =
    scanState === "complete" || scanState === "idle"
      ? ""
      : scanState === "scanning"
        ? " found so far"
        : " found (scan incomplete)";

  return (
    <>
      <PageHeader
        title="Delegate Lookup"
        description="Find every mailbox a person has delegate access to, and how long they have had it."
      />

      <PageBody>
        <FeedbackAlert message={message} />

        <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <UserSearch />
                Look up a delegate
              </CardTitle>
              <CardDescription>
                Gmail lists delegates per mailbox, so this checks every active
                mailbox in the tenant.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="space-y-2">
                <Label htmlFor="delegate">Delegate</Label>
                <div className="flex gap-2">
                  <Input
                    id="delegate"
                    placeholder="person@yourdomain.com"
                    value={delegate}
                    onChange={(e) => setDelegate(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && delegate && !scanning) {
                        void runLookup();
                      }
                    }}
                    disabled={scanning}
                  />
                  {scanning ? (
                    <Button variant="outline" onClick={cancelLookup}>
                      <X />
                      Cancel
                    </Button>
                  ) : (
                    <Button
                      variant="secondary"
                      onClick={() => void runLookup()}
                      disabled={!delegate}
                    >
                      <Search />
                      Search
                    </Button>
                  )}
                </div>
              </div>

              {progress && (
                <div className="flex items-start gap-2 text-sm text-muted-foreground">
                  {scanning && (
                    <Loader2 className="mt-0.5 size-4 shrink-0 animate-spin" />
                  )}
                  {scanState === "failed" && (
                    <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" />
                  )}
                  <span>
                    {summaryLine()}
                    {scanState === "failed" && failReason ? ` ${failReason}` : ""}
                  </span>
                </div>
              )}
              {scanning && waiting && (
                <p className="text-xs text-warning-fg" role="status">
                  {waiting}
                </p>
              )}
              {!scanning && resume && (
                <Button variant="outline" size="sm" onClick={() => void runLookup(resume)}>
                  <PlayCircle />
                  Check the rest
                </Button>
              )}

              <MoreInfo label="How the dates work">
                <p>
                  Google doesn&apos;t record when a delegate was added. Open
                  Admin knows the exact date for delegations granted through
                  it (from the{" "}
                  <Link
                    href={forTenant("/audit-log", tenantId)}
                    target="_blank"
                    className="underline underline-offset-2"
                  >
                    audit log
                  </Link>
                  ). For everything else it remembers when it first noticed the
                  delegation, so the longer you use this lookup the more
                  useful the dates become.
                </p>
              </MoreInfo>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <Inbox />
                Delegated mailboxes
              </CardTitle>
              {delegateInfo && (
                <CardDescription>
                  <span className="flex flex-wrap items-center gap-2">
                    <span>
                      {delegateInfo.fullName
                        ? `${delegateInfo.fullName} · ${delegateInfo.primaryEmail}`
                        : delegateInfo.primaryEmail}
                    </span>
                    {delegateInfo.suspended && (
                      <Badge variant="warning">Suspended</Badge>
                    )}
                    <span>
                      · {plural(matches.length, "mailbox", "mailboxes")}
                      {countSuffix}
                    </span>
                  </span>
                </CardDescription>
              )}
            </CardHeader>
            <CardContent>
              {matches.length === 0 ? (
                <EmptyState>{emptyText()}</EmptyState>
              ) : (
                <div className="space-y-2">
                  {matches.map((m) => {
                    const key = matchKey(m);
                    const state = VERIFICATION[m.verificationStatus];
                    const ownerLine = m.ownerName
                      ? `${m.ownerName} · ${m.owner}`
                      : m.owner;
                    return (
                      <div
                        key={key}
                        className="flex items-start justify-between gap-3 rounded-lg border bg-muted/30 p-3"
                      >
                        <div className="min-w-0 space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <p
                              className="truncate text-sm font-medium"
                              title={ownerLine}
                            >
                              {ownerLine}
                            </p>
                            <Badge variant={state?.variant ?? "warning"}>
                              {state?.label ?? m.verificationStatus}
                            </Badge>
                            {m.ownerSuspended && (
                              <Badge variant="outline">Suspended</Badge>
                            )}
                            {delegateInfo &&
                              m.delegateAddress !== delegateInfo.primaryEmail && (
                                <Badge variant="outline">
                                  Via alias {m.delegateAddress}
                                </Badge>
                              )}
                          </div>
                          {renderSince(m)}
                        </div>
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          aria-label={`Remove delegate access to ${m.owner}`}
                          onClick={() => {
                            setMessage(null);
                            setRemoveError(null);
                            setConfirmRemoveTarget(m);
                          }}
                          disabled={removing === key || scanning}
                        >
                          {removing === key ? (
                            <Loader2 className="animate-spin" />
                          ) : (
                            <Trash2 className="text-danger" />
                          )}
                        </Button>
                      </div>
                    );
                  })}
                  {historyIncomplete && (
                    <p className="text-xs text-muted-foreground">
                      The audit log was too long to read to the end, so some
                      grant dates may be missing.
                    </p>
                  )}
                </div>
              )}
            </CardContent>
          </Card>
        </div>

        {unscanned.length > 0 && (
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <AlertTriangle className="text-warning!" />
                {unscanned.length} mailbox{unscanned.length === 1 ? "" : "es"}{" "}
                couldn&apos;t be checked
              </CardTitle>
              <CardDescription>
                Usually accounts without a Gmail licence. Any delegation on
                these mailboxes is not shown above.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              <Button
                variant="outline"
                size="sm"
                aria-expanded={showUnscanned}
                onClick={() => setShowUnscanned((v) => !v)}
              >
                <ChevronRight
                  className={cn(
                    "transition-transform",
                    showUnscanned && "rotate-90"
                  )}
                />
                {showUnscanned ? "Hide details" : "Show details"}
              </Button>
              {showUnscanned && (
                <ul className="space-y-1 text-xs">
                  {unscanned.slice(0, UNSCANNED_SHOWN).map((u) => (
                    <li key={u.owner} className="flex flex-wrap gap-x-2">
                      <span className="font-medium">{u.owner}</span>
                      <span className="text-muted-foreground">{u.error}</span>
                    </li>
                  ))}
                  {unscanned.length > UNSCANNED_SHOWN && (
                    <li className="text-muted-foreground">
                      and {(unscanned.length - UNSCANNED_SHOWN).toLocaleString()} more
                    </li>
                  )}
                </ul>
              )}
            </CardContent>
          </Card>
        )}
      </PageBody>

      <ConfirmActionDialog
        open={!!confirmRemoveTarget}
        onOpenChange={(o) => {
          if (removing) return;
          if (!o) {
            setRemoveError(null);
            setConfirmRemoveTarget(null);
          }
        }}
        title="Remove mailbox delegate"
        summary={`${confirmRemoveTarget?.delegateAddress ?? ""} will lose access to ${
          confirmRemoveTarget?.owner ?? ""
        }'s mailbox.`}
        tenant={tenant ? { name: tenant.name, adminEmail: tenant.adminEmail } : null}
        severity="medium"
        confirmLabel={removeError ? "Try again" : "Remove delegate"}
        busy={!!removing}
        changes={[
          { label: "Mailbox owner", after: confirmRemoveTarget?.owner ?? "" },
          {
            label: "Delegate to remove",
            before: confirmRemoveTarget?.delegateAddress ?? "",
            after: "no longer has access",
            emphasis: true,
          },
        ]}
        error={removeError?.message}
        errorActions={
          removeError?.suspendedUser ? (
            <Button
              size="sm"
              variant="outline"
              onClick={() => setReactivateUser(removeError.suspendedUser as string)}
            >
              <UserCheck />
              Re-enable {removeError.suspendedUser}…
            </Button>
          ) : null
        }
        onConfirm={() => {
          if (confirmRemoveTarget) void removeDelegate(confirmRemoveTarget);
        }}
      />

      <ReactivateAccountDialog
        user={reactivateUser}
        onOpenChange={(o) => {
          if (!o) setReactivateUser(null);
        }}
        thenLabel={`Remove ${confirmRemoveTarget?.delegateAddress ?? ""} as a delegate from ${
          confirmRemoveTarget?.owner ?? ""
        }`}
        onReactivated={async (reactivated) => {
          setReactivateUser(null);
          if (confirmRemoveTarget) await removeDelegate(confirmRemoveTarget, reactivated);
        }}
      />
    </>
  );
}
