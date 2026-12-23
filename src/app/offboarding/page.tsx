"use client";

import { useEffect, useRef, useState } from "react";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Button } from "@/components/ui/button";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Separator } from "@/components/ui/separator";
import { Checkbox } from "@/components/ui/checkbox";
import { PageBody, PageHeader } from "@/components/page-header";
import { FeedbackAlert } from "@/components/feedback-alert";
import {
  UserMinus,
  Search,
  Loader2,
  CheckCircle2,
  XCircle,
  Circle,
  AlertTriangle,
} from "lucide-react";
import { MAY_BE_DONE } from "@/lib/job-request";
import {
  tfetch,
  useCurrentTenant,
  tenantPinProblem,
} from "@/lib/tenant-client";
import { useLeaveGuard } from "@/lib/use-leave-guard";
import { cn } from "@/lib/utils";
import {
  ConfirmActionDialog,
  type DiffRow,
} from "@/components/confirm-action-dialog";

interface PreflightUser {
  primaryEmail: string;
  name: { fullName: string };
  isAdmin: boolean;
  suspended: boolean;
  orgUnitPath: string;
}
interface Preflight {
  user: PreflightUser;
  /** Null when the token listing failed — the count is unknown, not zero. */
  tokenCount: number | null;
  tokens: Array<{ clientId: string; displayText: string }>;
  tokensError?: string | null;
}

type StepId =
  | "vacation"
  | "forward"
  | "calendar"
  | "drive"
  | "groups"
  | "revokeTokens"
  | "password"
  | "signOut"
  | "suspend";

type StepStatus = "pending" | "running" | "success" | "error" | "skipped";

interface StepDefinition {
  id: StepId;
  title: string;
  description: string;
  /** Lower number = earlier. Determines run order. */
  order: number;
  /** Whether this step needs a successor user to be set. */
  needsSuccessor: boolean;
  /** Default-on for typical offboarding. */
  defaultEnabled: boolean;
  /**
   * Severity hint for the diff dialog row — high gets the red emphasis
   * styling, "drive" and "suspend" especially.
   */
  emphasis?: boolean;
}

const STEPS: StepDefinition[] = [
  {
    id: "vacation",
    title: "Set vacation responder",
    description:
      "Replies to incoming mail to say they have left, for as long as the account is not suspended.",
    order: 1,
    needsSuccessor: false,
    defaultEnabled: true,
  },
  {
    id: "forward",
    title: "Forward email to successor",
    description:
      "New mail goes to the successor, for as long as the account is not suspended. The original is archived in the leaver's mailbox.",
    order: 2,
    needsSuccessor: true,
    defaultEnabled: true,
  },
  {
    id: "calendar",
    title: "Grant calendar ownership to successor",
    description:
      "The successor becomes an owner of the leaver's primary calendar. The leaver stays an owner too.",
    order: 3,
    needsSuccessor: true,
    defaultEnabled: true,
  },
  {
    id: "drive",
    title: "Transfer Drive ownership to successor",
    description:
      "Every Drive file the leaver owns goes to the successor. Google moves the files in the background, which can take minutes or hours. For a large transfer, check it has finished in the Admin console under Data & Migration.",
    order: 4,
    needsSuccessor: true,
    defaultEnabled: true,
    emphasis: true,
  },
  {
    id: "groups",
    title: "Remove from all groups",
    description:
      "Takes the leaver out of every group they belong to: mailing lists, access groups and shared resources.",
    order: 5,
    needsSuccessor: false,
    defaultEnabled: true,
  },
  {
    id: "revokeTokens",
    title: "Revoke all OAuth tokens",
    description:
      "Disconnects every third-party app they authorised, such as Slack or Zoom.",
    order: 6,
    needsSuccessor: false,
    defaultEnabled: true,
  },
  {
    id: "password",
    title: "Change the password",
    description:
      "To a random one that nobody gets to see, so they can't sign in again. The mailbox keeps working. If your people sign in through another provider, such as Okta or Entra, block them there as well.",
    order: 7,
    needsSuccessor: false,
    defaultEnabled: true,
  },
  {
    id: "signOut",
    title: "Sign out of all sessions",
    description: "Ends their web and mobile sessions at once.",
    order: 8,
    needsSuccessor: false,
    defaultEnabled: true,
  },
  {
    id: "suspend",
    title: "Suspend the account",
    description:
      "They can no longer sign in, and Google refuses new mail and invitations: forwarding and the vacation responder stop working. Leave it for later if mail still has to reach the successor. An admin can lift it again.",
    order: 9,
    needsSuccessor: false,
    // Not by default: it undoes the first two steps, and the two before it
    // already keep the leaver out.
    defaultEnabled: false,
    emphasis: true,
  },
];

/**
 * The fixed run order. Settings + transfers BEFORE we cut access — once a
 * user is suspended/signed-out/revoked, admin operations on their account
 * sometimes get flaky, and we don't want to discover that mid-flow.
 */
const RUN_ORDER: StepId[] = STEPS
  .slice()
  .sort((a, b) => a.order - b.order)
  .map((s) => s.id);

type StepResults = Record<StepId, { status: StepStatus; message?: string }>;


export default function Offboarding() {
  const { tenant, id: tenantId } = useCurrentTenant();
  const [email, setEmail] = useState("");
  const [successor, setSuccessor] = useState("");
  const [preflight, setPreflight] = useState<Preflight | null>(null);
  const [enabled, setEnabled] = useState<Record<StepId, boolean>>(
    () =>
      Object.fromEntries(STEPS.map((s) => [s.id, s.defaultEnabled])) as Record<
        StepId,
        boolean
      >
  );
  const [vacationSubject, setVacationSubject] = useState("Out of office");
  const [vacationMessage, setVacationMessage] = useState(
    "I'm no longer with the company. Please reach out to my team for any open items."
  );
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  // Mirrors `running` for the tenant effect: a run in flight keeps its panel.
  const runningRef = useRef(false);
  const [results, setResults] = useState<StepResults>({} as StepResults);
  // The tenant the looked-up user belongs to. A lookup made in one tenant
  // must never drive a run in another, so Review needs this to match the
  // tenant the page is on now.
  const [preflightTenant, setPreflightTenant] = useState<{
    id: string | null;
    name: string | null;
  } | null>(null);
  // What the current (or last) run was pinned to, for its panel.
  const [runInfo, setRunInfo] = useState<{
    user: string;
    tenantName: string | null;
  } | null>(null);
  // The successor's address typed a second time when it is outside the
  // tenant's verified domains: the server's confirmExternal comes from this,
  // never from the successor field itself.
  const [externalConfirm, setExternalConfirm] = useState("");
  const [lookingUp, setLookingUp] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Verified domains for detecting an external successor. null = unknown
  // (not loaded / lookup failed) → treat as external, fail-safe, matching the
  // server guard on the forward/calendar steps.
  const [verifiedDomains, setVerifiedDomains] = useState<string[] | null>(null);

  // Stop the multi-step run and skip post-unmount state updates if the user
  // navigates away — the destructive steps must not keep firing invisibly.
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  useLeaveGuard(
    running ? "The offboarding is still running. Leave this page and the steps that are left don't run?" : null,
    () => (alive.current = false)
  );
  const tenantIdRef = useRef(tenantId);
  tenantIdRef.current = tenantId;

  // Security Check links here with the account already chosen
  // (/offboarding?user=...). Only the field is filled in: nothing is looked up
  // or run until the operator presses the buttons themselves. Read from the
  // location in an effect rather than through useSearchParams, which would
  // force the whole page behind a Suspense boundary for one optional value.
  useEffect(() => {
    const user = new URLSearchParams(window.location.search).get("user")?.trim();
    if (user && user.length <= 320 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(user)) {
      setEmail(user);
    }
  }, []);

  // Effect-run marker for the lookup staleness guard below.
  const lookupSeq = useRef(0);

  useEffect(() => {
    // Cancelled flag: a tenant switch must not let the previous tenant's
    // in-flight domains response land afterwards and misclassify successors.
    let cancelled = false;
    setVerifiedDomains(null);
    // A confirmation opened under the previous tenant must not survive the
    // switch: left open, it would confirm a run against the new tenant, and
    // left "open" behind an unmounted dialog, the next lookup popped it
    // straight up.
    setConfirmOpen(false);
    setDialogError(null);
    setExternalConfirm("");
    // The looked-up user and step results are tenant-scoped too: keeping them
    // across a switch pairs tenant B's confirmation dialog with tenant A's
    // user, burning a fully-confirmed run on guaranteed server-side failures.
    lookupSeq.current++;
    // The seq bump above means any in-flight lookup's `finally` will skip its
    // own setLookingUp(false) (it's guarded to the latest seq) — clear the
    // spinner here or it stays on forever and blocks all future lookups.
    setLookingUp(false);
    // A run in flight is left alone: its requests are pinned to its tenant,
    // and blanking the page would hide steps that are still firing. Its
    // panel names the tenant, and Review stays off until the user is looked
    // up again here (preflightTenant no longer matches).
    if (!runningRef.current) {
      setPreflight(null);
      setPreflightTenant(null);
      setResults({} as StepResults);
      setRunInfo(null);
    }
    tfetch("/api/admin/domains", {}, tenantId)
      .then((r) => r.json())
      .then((d) => {
        if (cancelled) return;
        if (d?.success && Array.isArray(d.data)) {
          setVerifiedDomains(
            d.data
              .filter((x: { verified?: boolean }) => x.verified)
              .map((x: { domainName: string }) => x.domainName.toLowerCase())
          );
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [tenantId]);

  const successorDomain = successor.includes("@")
    ? successor.slice(successor.indexOf("@") + 1).trim().toLowerCase()
    : "";
  const successorIsExternal =
    !!successorDomain &&
    (verifiedDomains === null || !verifiedDomains.includes(successorDomain));

  const lookup = async () => {
    // The Enter-key handler can fire while a lookup is already in flight; two
    // racing lookups could otherwise resolve out of order and leave the
    // preflight card (and the typed confirmation it feeds) showing a DIFFERENT
    // user than the input — the run would then target the wrong real account.
    if (!email.trim() || lookingUp || running) return;
    const seq = ++lookupSeq.current;
    const pinnedTenantId = tenantId;
    const pinnedTenantName = tenant?.name ?? null;
    setLookingUp(true);
    setError(null);
    setConfirmOpen(false);
    setPreflight(null);
    setPreflightTenant(null);
    setResults({} as StepResults);
    setRunInfo(null);
    try {
      const res = await tfetch(
        `/api/offboarding/preflight?user=${encodeURIComponent(email)}`,
        {},
        pinnedTenantId
      );
      const data = await res.json();
      if (seq !== lookupSeq.current) return;
      if (data.success) {
        setPreflight(data.data);
        setPreflightTenant({ id: pinnedTenantId, name: pinnedTenantName });
      } else {
        setError(data.error || "Failed to look up user");
      }
    } catch {
      if (seq !== lookupSeq.current) return;
      setError("Could not reach the server.");
    } finally {
      if (seq === lookupSeq.current) setLookingUp(false);
    }
  };

  // Google hands Drive files over inside the organisation only. Known only
  // once the verified domains are: until then the server decides.
  const driveNeedsInsider = successorIsExternal && verifiedDomains !== null;
  const runs = (id: StepId) => enabled[id] && !(id === "drive" && driveNeedsInsider);
  const selectedSteps = STEPS.filter((s) => runs(s.id));
  const mailStops = runs("suspend") && (runs("forward") || runs("vacation"));
  const canStillSignIn = !runs("suspend") && !(runs("password") && runs("signOut"));
  const needsSuccessor = selectedSteps.some((s) => s.needsSuccessor);
  // The box goes by what is ticked, not by what would run: a domain that is
  // half typed counts as outside, and Drive, for one, is then left out.
  const asksForSuccessor = STEPS.some((s) => s.needsSuccessor && enabled[s.id]);
  // Compared with the account the lookup found, not with what was typed in
  // the Leaver box: that may be an alias, or edited since the lookup.
  const leaverAddress = preflight?.user.primaryEmail.toLowerCase() ?? "";
  const successorIsLeaver =
    !!successor.trim() &&
    !!leaverAddress &&
    successor.trim().toLowerCase() === leaverAddress;
  const successorOk =
    !needsSuccessor ||
    (/^\S+@\S+\.\S+$/.test(successor.trim()) && !successorIsLeaver);
  // An outside successor gets this user's mail, calendar and Drive: the
  // operator types its address a second time to say they mean it.
  const externalConfirmNeeded = needsSuccessor && successorIsExternal;
  const externalConfirmOk =
    !externalConfirmNeeded ||
    externalConfirm.trim().toLowerCase() === successor.trim().toLowerCase();
  const preflightIsCurrent = !!preflightTenant && preflightTenant.id === tenantId;

  const canReview =
    !!preflight &&
    preflightIsCurrent &&
    selectedSteps.length > 0 &&
    successorOk &&
    externalConfirmOk &&
    !preflight.user.isAdmin && // we'll display a warning if admin
    !running;

  /**
   * Build the diff rows for the confirmation dialog. Order matches RUN_ORDER
   * so the user sees what will happen first → last.
   */
  function buildDiff(): DiffRow[] {
    const rows: DiffRow[] = [
      { label: "Leaver", after: preflight?.user.primaryEmail ?? "" },
    ];
    if (needsSuccessor) {
      rows.push({
        label: "Successor",
        after: successor.trim(),
      });
    }
    rows.push({
      label: "Steps to run",
      after: `${selectedSteps.length}, in the order below`,
    });
    for (const id of RUN_ORDER) {
      if (!runs(id)) continue;
      const def = STEPS.find((s) => s.id === id)!;
      let detail = def.title;
      if (id === "vacation") {
        detail = `Vacation responder on, subject ${JSON.stringify(vacationSubject.slice(0, 60))}`;
      } else if (id === "forward") {
        detail = `Forward new mail to ${successor} and archive the originals`;
      } else if (id === "calendar") {
        detail = `Make ${successor} an owner of the primary calendar`;
      } else if (id === "drive") {
        detail = `Transfer every Drive file to ${successor}`;
      } else if (id === "revokeTokens") {
        detail =
          preflight?.tokenCount == null
            ? "Revoke all OAuth tokens (the lookup could not count them)"
            : `Revoke ${preflight.tokenCount} OAuth token${preflight.tokenCount === 1 ? "" : "s"}`;
      } else if (id === "signOut") {
        detail = "Sign out of all sessions";
      } else if (id === "password") {
        detail = "Change the password to a random one that nobody sees";
      } else if (id === "suspend") {
        detail = mailStops
          ? "Suspend the account. New mail is refused from then on, so the forwarding and vacation responder above stop"
          : "Suspend the account: they can no longer sign in, and new mail is refused";
      }
      rows.push({
        label: def.title,
        after: detail,
        emphasis: def.emphasis,
      });
    }
    return rows;
  }

  const runAll = async () => {
    if (!preflight || runningRef.current) return;
    const pinnedTenantId = tenantId;
    const problem = await tenantPinProblem(pinnedTenantId);
    if (problem) {
      setDialogError(problem);
      return;
    }
    if (!alive.current) return;
    if (
      tenantIdRef.current !== pinnedTenantId ||
      preflightTenant?.id !== pinnedTenantId
    ) {
      setDialogError("The tenant changed. Look the user up again.");
      return;
    }
    // Everything the run sends is pinned here, so nothing edited on the page
    // while it runs (or a tenant switch) changes what the later steps do.
    const pinnedUser = preflight.user.primaryEmail;
    const pinnedSuccessor = successor.trim();
    const pinnedSteps = new Set(selectedSteps.map((s) => s.id));
    const pinnedVacationSubject = vacationSubject;
    const pinnedVacationMessage = vacationMessage;
    // Sent only when the page judged the successor external, and only as the
    // operator typed it: the server compares it with the successor.
    const pinnedConfirmExternal = externalConfirmNeeded
      ? externalConfirm.trim()
      : undefined;
    runningRef.current = true;
    setRunning(true);
    setRunInfo({ user: pinnedUser, tenantName: preflightTenant?.name ?? null });
    setError(null);
    setDialogError(null);
    // The step list behind the dialog is where the run shows its progress.
    setConfirmOpen(false);
    const newResults: StepResults = {} as StepResults;

    // Once any step fails, the account is not suspended: Google won't let
    // anybody change a suspended mailbox, so the failed step could not be run
    // again. The password change and the sign-out still run. They get in
    // nobody's way, and a leaver must not keep their access because a file
    // transfer failed.
    let hadFailure = false;

    for (const id of RUN_ORDER) {
      if (!alive.current) return;
      if (!pinnedSteps.has(id)) {
        newResults[id] = { status: "skipped" };
        setResults({ ...newResults });
        continue;
      }
      if (hadFailure && id === "suspend") {
        newResults[id] = {
          status: "skipped",
          message: "Held back because an earlier step failed. Fix that, then run again.",
        };
        setResults({ ...newResults });
        continue;
      }
      newResults[id] = { status: "running" };
      setResults({ ...newResults });

      try {
        const res = await tfetch(
          "/api/offboarding/step",
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              step: id,
              user: pinnedUser,
              // Every step requires the typed confirmation server-side too —
              // send the pinned preflight address the dialog just confirmed.
              confirm: pinnedUser,
              successor: pinnedSuccessor,
              vacationSubject: pinnedVacationSubject,
              vacationMessage: pinnedVacationMessage,
              confirmExternal: pinnedConfirmExternal,
            }),
          },
          pinnedTenantId
        );
        const data = await res.json();
        const ok = !!data.success;
        if (!ok) hadFailure = true;
        newResults[id] = {
          status: ok ? "success" : "error",
          message: ok
            ? data.data?.message ||
              data.data?.note ||
              "Done"
            : data.error || "Failed",
        };
      } catch {
        hadFailure = true;
        newResults[id] = { status: "error", message: MAY_BE_DONE };
      }
      if (!alive.current) return;
      setResults({ ...newResults });
    }

    runningRef.current = false;
    if (!alive.current) return;
    setRunning(false);
  };

  // How the last run went, in a line that is true of a run that failed too.
  const failedSteps = STEPS.filter((s) => results[s.id]?.status === "error");
  const heldBack = STEPS.filter((s) => results[s.id]?.status === "skipped" && results[s.id]?.message);
  const outcome = [
    failedSteps.length > 0
      ? `${failedSteps.map((s) => `"${s.title}"`).join(", ")} failed`
      : "",
    heldBack.length > 0 ? "the account was not suspended" : "",
  ]
    .filter(Boolean)
    .join(", and ");

  const statusIcon = (s: StepStatus) => {
    switch (s) {
      case "success":
        return <CheckCircle2 className="size-4 shrink-0 text-success" />;
      case "error":
        return <XCircle className="size-4 shrink-0 text-danger" />;
      case "running":
        return <Loader2 className="size-4 shrink-0 animate-spin text-info" />;
      case "skipped":
        return <Circle className="size-4 shrink-0 text-muted-foreground" />;
      default:
        return <Circle className="size-4 shrink-0 text-muted-foreground" />;
    }
  };

  return (
    <>
      <PageHeader
        title="Offboarding"
        description="Hand a leaver's mail, calendar and files to a successor, then cut off their access, in one run."
      />

      <PageBody width="narrow">
        <FeedbackAlert message={error ? { type: "error", text: error } : null} />

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <UserMinus />
              Plan the offboarding
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-6">
            {/* Lookup */}
            <div className="space-y-2">
              <Label htmlFor="user">Leaver</Label>
              <div className="flex gap-2">
                <Input
                  id="user"
                  placeholder="leaver@yourdomain.com"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  onKeyDown={(e) =>
                    e.key === "Enter" && !lookingUp && !running && lookup()
                  }
                  disabled={running}
                />
                <Button
                  variant="secondary"
                  onClick={lookup}
                  disabled={!email.trim() || lookingUp || running}
                >
                  {lookingUp ? <Loader2 className="animate-spin" /> : <Search />}
                  Look up
                </Button>
              </div>
            </div>

            {preflight && (
              <>
                <div className="space-y-2 rounded-lg border bg-muted/30 p-4">
                  <p className="text-sm font-medium">{preflight.user.name.fullName}</p>
                  <p className="text-xs text-muted-foreground">
                    {preflight.user.primaryEmail}
                    {/* The root organisational unit is "/": nothing to show. */}
                    {preflight.user.orgUnitPath && preflight.user.orgUnitPath !== "/"
                      ? ` · ${preflight.user.orgUnitPath}`
                      : ""}
                  </p>
                  <div className="flex flex-wrap gap-1.5">
                    {preflight.user.suspended && (
                      <Badge variant="destructive">Already suspended</Badge>
                    )}
                    <Badge variant="secondary">
                      {preflight.tokenCount == null
                        ? "OAuth tokens: count unavailable"
                        : `${preflight.tokenCount} OAuth token${
                            preflight.tokenCount === 1 ? "" : "s"
                          }`}
                    </Badge>
                  </div>
                </div>

                {preflight.user.isAdmin && (
                  <Alert variant="destructive">
                    <AlertTriangle />
                    <AlertDescription>
                      This user is a <strong>super admin</strong>, and an admin
                      cannot be offboarded here. Remove their admin role in the
                      Admin console first.
                    </AlertDescription>
                  </Alert>
                )}

                {/* Successor */}
                {asksForSuccessor && (
                  <div className="space-y-2">
                    <Label htmlFor="successor">Successor</Label>
                    <Input
                      id="successor"
                      placeholder="manager@yourdomain.com"
                      value={successor}
                      onChange={(e) => {
                        setSuccessor(e.target.value);
                        // A confirmation typed for one address must not
                        // carry over to another.
                        setExternalConfirm("");
                      }}
                      disabled={running}
                    />
                    {successorIsLeaver && (
                      <p className="text-xs text-danger">
                        The successor must be someone other than the leaver (
                        {preflight.user.primaryEmail}).
                      </p>
                    )}
                    {externalConfirmNeeded && !successorIsLeaver && (
                      <>
                        <Alert variant="warning">
                          <AlertTriangle />
                          <AlertDescription>
                            <strong>{successor.trim()}</strong> is outside your
                            organisation
                            {verifiedDomains === null
                              ? ", or its domains could not be checked"
                              : ""}
                            . The leaver&apos;s forwarded mail and primary
                            calendar would go to an account you do not control.
                          </AlertDescription>
                        </Alert>
                        <div className="space-y-1.5">
                          <Label htmlFor="externalConfirm" className="text-xs">
                            Type the successor&apos;s address to confirm
                          </Label>
                          <Input
                            id="externalConfirm"
                            value={externalConfirm}
                            onChange={(e) => setExternalConfirm(e.target.value)}
                            placeholder={successor.trim()}
                            className="font-mono text-sm"
                            autoComplete="off"
                            spellCheck={false}
                            disabled={running}
                          />
                        </div>
                      </>
                    )}
                  </div>
                )}

                <Separator />

                {/* Steps */}
                <div className="space-y-2">
                  <p className="text-sm font-medium">Steps to run</p>
                  <p className="text-xs text-muted-foreground">
                    They run in the order shown, so access is cut last.
                  </p>
                  <ul className="space-y-2">
                    {STEPS.map((s) => (
                      <li
                        key={s.id}
                        className="flex items-start gap-3 rounded-lg border bg-muted/30 p-3"
                      >
                        <Checkbox
                          id={`step-${s.id}`}
                          checked={runs(s.id)}
                          onChange={(e) =>
                            setEnabled((prev) => ({
                              ...prev,
                              [s.id]: e.target.checked,
                            }))
                          }
                          className="mt-0.5"
                          disabled={running || (s.id === "drive" && driveNeedsInsider)}
                        />
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <label
                              htmlFor={`step-${s.id}`}
                              className="cursor-pointer text-sm font-medium"
                            >
                              {s.title}
                            </label>
                            {s.emphasis && (
                              <Badge variant="warning">High impact</Badge>
                            )}
                            {results[s.id] && (
                              <span className="ml-auto flex items-center gap-1.5 text-xs">
                                {statusIcon(results[s.id].status)}
                                {results[s.id].message}
                              </span>
                            )}
                          </div>
                          <p className="mt-0.5 text-xs text-muted-foreground">
                            {s.id === "drive" && driveNeedsInsider
                              ? `Google only hands Drive files over inside the organisation, and ${successor.trim()} is outside it. Transfer them to somebody inside in a run of its own.`
                              : s.description}
                          </p>
                        </div>
                      </li>
                    ))}
                  </ul>
                </div>

                {(mailStops || canStillSignIn) && (
                  <Alert variant="warning" data-testid="offboarding-conflict">
                    <AlertTriangle />
                    <AlertDescription>
                      {mailStops ? (
                        <>
                          <strong>Suspending stops the mail.</strong> Google refuses new mail to a
                          suspended account, so the forwarding and the vacation responder set up
                          here stop as soon as the last step has run. To keep them, leave Suspend
                          off: a changed password and a sign-out keep the leaver out.
                        </>
                      ) : (
                        <>
                          <strong>The leaver can still get in.</strong> Pick &quot;Change the
                          password&quot; and &quot;Sign out of all sessions&quot;, or suspend the
                          account.
                        </>
                      )}
                    </AlertDescription>
                  </Alert>
                )}

                {enabled.vacation && (
                  <div className="space-y-2 rounded-lg border p-3">
                    <p className="text-xs font-medium">Vacation responder</p>
                    <div className="space-y-1.5">
                      <Label htmlFor="vacSubject" className="text-xs">
                        Subject
                      </Label>
                      <Input
                        id="vacSubject"
                        value={vacationSubject}
                        onChange={(e) => setVacationSubject(e.target.value)}
                        disabled={running}
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="vacBody" className="text-xs">
                        Message
                      </Label>
                      <Textarea
                        id="vacBody"
                        value={vacationMessage}
                        onChange={(e) => setVacationMessage(e.target.value)}
                        rows={4}
                        disabled={running}
                      />
                    </div>
                  </div>
                )}

                {runInfo && (running || Object.keys(results).length > 0) && (
                  <p
                    data-testid="offboarding-outcome"
                    className={cn(
                      "flex items-center gap-1.5 text-xs",
                      !running && outcome ? "font-medium text-danger-fg" : "text-muted-foreground"
                    )}
                  >
                    {running && <Loader2 className="size-3.5 shrink-0 animate-spin" />}
                    {running
                      ? "Offboarding"
                      : outcome
                        ? "The offboarding is not finished for"
                        : "All the steps you picked are done for"}{" "}
                    {runInfo.user}
                    {runInfo.tenantName ? ` in ${runInfo.tenantName}` : ""}
                    {running ? "…" : outcome ? `: ${outcome}.` : "."}
                    {runInfo.tenantName && tenant && tenant.name !== runInfo.tenantName
                      ? ` You have since switched to ${tenant.name}; ${running ? "this run carries on against" : "this ran against"} ${runInfo.tenantName}.`
                      : ""}
                  </p>
                )}
                {!preflightIsCurrent && !running && (
                  <Alert variant="warning">
                    <AlertTriangle />
                    <AlertDescription>
                      This user was looked up in{" "}
                      {preflightTenant?.name ?? "another tenant"}. Look them up
                      again to offboard them in the tenant shown in the sidebar.
                    </AlertDescription>
                  </Alert>
                )}

                <p className="text-sm text-muted-foreground">
                  If a step fails, the others still run, except that the account
                  is not suspended: Google won&apos;t let anybody change a suspended
                  mailbox. Fix the problem, then run the steps that are left.
                </p>

                <Button
                  onClick={() => {
                    setDialogError(null);
                    setConfirmOpen(true);
                  }}
                  disabled={!canReview}
                >
                  <UserMinus />
                  Review &amp; run offboarding
                </Button>
              </>
            )}
          </CardContent>
        </Card>
      </PageBody>

      {preflight && (
        <ConfirmActionDialog
          open={confirmOpen}
          onOpenChange={(o) => {
            if (running) return;
            if (!o) setDialogError(null);
            setConfirmOpen(o);
          }}
          title={`Offboard ${preflight.user.primaryEmail}`}
          summary="The steps run one after another. If one fails, the others still run, but the account is not suspended, so you can fix the problem and run what is left."
          tenant={tenant ? { name: tenant.name, adminEmail: tenant.adminEmail } : null}
          severity="high"
          confirmPhrase={preflight.user.primaryEmail}
          confirmLabel={`Run ${selectedSteps.length} step${selectedSteps.length === 1 ? "" : "s"}`}
          busy={running}
          changes={buildDiff()}
          warnings={
            <>
              {externalConfirmNeeded && successor.trim() && (
                <p className="mb-2">
                  <strong>{successor.trim()}</strong> is outside this
                  tenant&apos;s verified domains: what is handed over goes to an
                  external account.
                </p>
              )}
              {mailStops && (
                <p className="mb-2">
                  <strong>New mail stops with the suspension.</strong> It is not
                  forwarded and nobody gets the vacation reply: Google refuses it.
                </p>
              )}
              <strong>Drive transfer is irreversible without admin support.</strong>{" "}
              Suspending the account is reversible (un-suspend), but revoked
              OAuth tokens and forced sign-outs are not: the leaver would
              re-authorise apps after un-suspension.
            </>
          }
          error={dialogError}
          onConfirm={runAll}
        />
      )}
    </>
  );
}
