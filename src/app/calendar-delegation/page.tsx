"use client";

import { useEffect, useRef, useState } from "react";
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { Badge } from "@/components/ui/badge";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { PageBody, PageHeader } from "@/components/page-header";
import { EmptyState } from "@/components/empty-state";
import { FeedbackAlert } from "@/components/feedback-alert";
import {
  AlertTriangle,
  CalendarDays,
  Loader2,
  Trash2,
  UserPlus,
  Search,
} from "lucide-react";
import { MAY_BE_DONE } from "@/lib/job-request";
import { tfetch, useCurrentTenant } from "@/lib/tenant-client";
import { ConfirmActionDialog } from "@/components/confirm-action-dialog";

interface AclRule {
  id: string;
  role: string;
  scope: {
    type: string;
    value: string;
  };
}

/** The levels this page can grant, in Google's order, as the page words them. */
const ROLE_LABELS: Record<string, string> = {
  freeBusyReader: "Free/busy only",
  reader: "View all details",
  writer: "Edit events",
  owner: "Full control (owner)",
};

const ROLE_BADGES: Record<string, "secondary" | "info" | "warning" | "accent"> = {
  freeBusyReader: "secondary",
  reader: "info",
  writer: "warning",
  owner: "accent",
};

/** A rule's level in the page's words. "none" is one Google can return. */
const roleLabel = (role: string) =>
  ROLE_LABELS[role] ?? (role === "none" ? "No access" : role);

/** Who a rule is for. Google's "default" scope is the public. */
function scopeLabel(scope: AclRule["scope"] | undefined): string {
  if (scope?.type === "default") return "Anyone (public)";
  if (scope?.type === "domain" && scope.value) return `Everyone at ${scope.value}`;
  return scope?.value || scope?.type || "";
}

/** A grant as it stood when its confirmation opened. */
interface PendingAdd {
  calendar: string;
  delegate: string;
  role: string;
  /** Outside the tenant's verified domains (or the domains are unknown). */
  external: boolean;
}

/** A removal as it stood when its confirmation opened. */
interface PendingRemove {
  calendar: string;
  rule: AclRule;
}

export default function CalendarDelegation() {
  const { tenant, id: tenantId } = useCurrentTenant();
  const [calendarId, setCalendarId] = useState("");
  const [delegateEmail, setDelegateEmail] = useState("");
  const [role, setRole] = useState("reader");
  const [aclRules, setAclRules] = useState<AclRule[]>([]);
  // The calendar the displayed rules were actually fetched for. Remove actions
  // target THIS, not the live input, so editing the field after searching can't
  // send a delete against a different calendar.
  const [listedCalendar, setListedCalendar] = useState("");
  const [loading, setLoading] = useState(false);
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<string | null>(null);
  // What each dialog acts on, pinned when it opens: a lookup that finishes
  // while a dialog is open must not change what its Confirm does.
  const [pendingAdd, setPendingAdd] = useState<PendingAdd | null>(null);
  const [pendingRemove, setPendingRemove] = useState<PendingRemove | null>(null);
  const [addError, setAddError] = useState<string | null>(null);
  const [removeError, setRemoveError] = useState<string | null>(null);
  // Tenant's verified domains (aliases included), for flagging an outside
  // grantee. null = not loaded / lookup failed → treated as outside, the same
  // fail-safe the server's gate uses.
  const [verifiedDomains, setVerifiedDomains] = useState<string[] | null>(null);
  const [message, setMessage] = useState<{
    type: "success" | "error" | "warning";
    text: string;
  } | null>(null);

  // Live tenant id for staleness checks inside async closures.
  const tenantIdRef = useRef(tenantId);
  tenantIdRef.current = tenantId;
  // Only the latest list request may fill the panel: a slow lookup of one
  // calendar must not land after a newer one, or after a tenant switch.
  const listSeq = useRef(0);

  // Clear everything tenant-scoped when the tenant changes — rules fetched
  // for tenant A must never drive removals against tenant B, and a dialog
  // opened under A must not confirm under B.
  useEffect(() => {
    let cancelled = false;
    listSeq.current++;
    setLoading(false);
    setAclRules([]);
    setListedCalendar("");
    setPendingAdd(null);
    setPendingRemove(null);
    setAddError(null);
    setRemoveError(null);
    setVerifiedDomains(null);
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

  const isExternal = (address: string) => {
    const at = address.lastIndexOf("@");
    const domain = at === -1 ? "" : address.slice(at + 1).trim().toLowerCase();
    return !!domain && (verifiedDomains === null || !verifiedDomains.includes(domain));
  };

  const listAcl = async (calendarOverride?: string) => {
    // calendarOverride lets refresh-after-change re-list the calendar the
    // change ran against — the live input may have been retyped since.
    const calendar = (calendarOverride ?? calendarId).trim();
    if (!calendar) return;
    const seq = ++listSeq.current;
    setLoading(true);
    setMessage(null);
    // Pin the tenant this list belongs to, and discard the response if the
    // tenant changed while it was in flight — otherwise a stale tenant-A list
    // repopulates the UI under tenant B and defeats the listedCalendar guard.
    const pinnedTenantId = tenantId;
    const isLatest = () =>
      listSeq.current === seq && tenantIdRef.current === pinnedTenantId;

    try {
      const res = await tfetch(
        `/api/gws/calendar-delegation?calendarId=${encodeURIComponent(calendar)}`,
        {},
        pinnedTenantId
      );
      const result = await res.json();
      if (!isLatest()) return;

      if (result.success && result.data?.items) {
        setAclRules(result.data.items);
        setListedCalendar(calendar);
        if (result.data.nextPageToken) {
          // The server caps the walk at 1,000 rules and tells us more exist —
          // dropping that signal would present a partial ACL as the whole one.
          setMessage({
            type: "warning",
            text: `Showing the first ${result.data.items.length} access rules. This calendar has more that are not listed here.`,
          });
        }
      } else if (result.success) {
        setAclRules([]);
        setListedCalendar(calendar);
      } else {
        setMessage({ type: "error", text: result.error || "Could not load the access rules." });
      }
    } catch {
      if (!isLatest()) return;
      setMessage({ type: "error", text: "Could not reach the server." });
    } finally {
      if (listSeq.current === seq) setLoading(false);
    }
  };

  const openAdd = () => {
    const calendar = calendarId.trim();
    const delegate = delegateEmail.trim();
    if (!calendar || !delegate) return;
    setMessage(null);
    setAddError(null);
    setPendingAdd({ calendar, delegate, role, external: isExternal(delegate) });
  };

  const addAcl = async (p: PendingAdd) => {
    setAdding(true);
    setMessage(null);
    setAddError(null);
    const pinnedTenantId = tenantId;
    const isOwner = p.role === "owner";

    try {
      const res = await tfetch(
        "/api/gws/calendar-delegation",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            calendarId: p.calendar,
            delegateEmail: p.delegate,
            role: p.role,
            // An owner grant needs the delegate's address typed in the dialog
            // (the server checks it), and the dialog only confirms once it
            // matches — so this is what the operator typed.
            confirm: isOwner ? p.delegate : undefined,
            // Only when this page judged the address external, from the same
            // typed phrase: the server's own check of outside owners then
            // sees an intentional grant rather than one the page assumed.
            confirmExternal: isOwner && p.external ? p.delegate : undefined,
          }),
        },
        pinnedTenantId
      );
      const result = await res.json();
      if (tenantIdRef.current !== pinnedTenantId) return;

      if (result.success) {
        setDelegateEmail("");
        setPendingAdd(null);
        // Refresh first, then set the message: listAcl clears messages in its
        // synchronous prologue, so setting it earlier batches a set+clear into
        // one render and the success feedback is never painted.
        await listAcl(p.calendar);
        if (tenantIdRef.current !== pinnedTenantId) return;
        setMessage({
          type: "success",
          text: `Gave ${p.delegate} access to ${p.calendar}'s calendar`,
        });
      } else {
        // Stay in the dialog: that is where the operator is looking.
        setAddError(result.error || "The access could not be granted.");
      }
    } catch {
      if (tenantIdRef.current !== pinnedTenantId) return;
      setAddError(MAY_BE_DONE);
    } finally {
      setAdding(false);
    }
  };

  const removeAcl = async (p: PendingRemove) => {
    setRemoving(p.rule.id);
    setMessage(null);
    setRemoveError(null);
    const pinnedTenantId = tenantId;

    try {
      const res = await tfetch(
        "/api/gws/calendar-delegation",
        {
          method: "DELETE",
          headers: { "Content-Type": "application/json" },
          // The calendar and rule the dialog was opened for, never the live
          // input or a list that loaded since. Removing an owner needs the
          // owner's address, which the dialog had the operator type.
          body: JSON.stringify({
            calendarId: p.calendar,
            ruleId: p.rule.id,
            confirm: p.rule.role === "owner" ? p.rule.scope?.value : undefined,
          }),
        },
        pinnedTenantId
      );
      const result = await res.json();
      if (tenantIdRef.current !== pinnedTenantId) return;

      if (result.success) {
        setPendingRemove(null);
        // Refresh the calendar the removal actually ran against. Refresh
        // before messaging — listAcl's prologue clears messages, which would
        // erase this success text in the same batched render.
        await listAcl(p.calendar);
        if (tenantIdRef.current !== pinnedTenantId) return;
        setMessage({
          type: "success",
          text: `Removed ${scopeLabel(p.rule.scope)}'s access to ${p.calendar}'s calendar`,
        });
      } else {
        setRemoveError(result.error || "The access could not be removed.");
      }
    } catch {
      if (tenantIdRef.current !== pinnedTenantId) return;
      setRemoveError(MAY_BE_DONE);
    } finally {
      setRemoving(null);
    }
  };

  const delegateLooksExternal = !!delegateEmail.trim() && isExternal(delegateEmail.trim());
  const addIsOwner = pendingAdd?.role === "owner";

  return (
    <>
      <PageHeader
        title="Calendar Delegation"
        description="Share a user's calendar with someone else, and choose what they can see and do."
      />

      <PageBody>
        <FeedbackAlert message={message} />

        <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <CalendarDays />
                Manage calendar access
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="space-y-2">
                <Label htmlFor="calendarId">Calendar (the user&apos;s email address)</Label>
                <div className="flex gap-2">
                  <Input
                    id="calendarId"
                    placeholder="user@yourdomain.com"
                    value={calendarId}
                    onChange={(e) => setCalendarId(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && calendarId && !loading) void listAcl();
                    }}
                  />
                  <Button
                    variant="secondary"
                    onClick={() => listAcl()}
                    disabled={!calendarId || loading}
                  >
                    {loading ? <Loader2 className="animate-spin" /> : <Search />}
                    Look up
                  </Button>
                </div>
              </div>

              <Separator />

              <div className="space-y-2">
                <Label htmlFor="delegateEmail">Grant access to</Label>
                <Input
                  id="delegateEmail"
                  placeholder="colleague@yourdomain.com"
                  value={delegateEmail}
                  onChange={(e) => setDelegateEmail(e.target.value)}
                />
              </div>

              {delegateLooksExternal && (
                <Alert variant="warning">
                  <AlertTriangle />
                  <AlertDescription>
                    This address is outside your organisation
                    {verifiedDomains === null
                      ? " (or the tenant's domains couldn't be checked)"
                      : ""}
                    .
                  </AlertDescription>
                </Alert>
              )}

              <div className="space-y-2">
                <Label htmlFor="role">Permission level</Label>
                <Select
                  value={role}
                  onValueChange={(v) => v && setRole(v)}
                  items={ROLE_LABELS}
                >
                  <SelectTrigger id="role">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {Object.entries(ROLE_LABELS).map(([value, label]) => (
                      <SelectItem key={value} value={value}>
                        {label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {role === "owner" && (
                  <p className="text-xs text-muted-foreground">
                    An owner can also change who the calendar is shared with,
                    and delete it.
                  </p>
                )}
              </div>

              <Button
                onClick={openAdd}
                disabled={!calendarId.trim() || !delegateEmail.trim() || adding}
              >
                {adding ? <Loader2 className="animate-spin" /> : <UserPlus />}
                Review &amp; grant access
              </Button>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>Current access rules</CardTitle>
              {listedCalendar && aclRules.length > 0 && (
                <CardDescription>
                  {aclRules.length} for {listedCalendar}
                </CardDescription>
              )}
            </CardHeader>
            <CardContent>
              {aclRules.length === 0 ? (
                <EmptyState>
                  {listedCalendar
                    ? `No access rules for ${listedCalendar}.`
                    : "Look up a calendar to see who has access to it."}
                </EmptyState>
              ) : (
                <div className="space-y-2">
                  {aclRules.map((rule) => {
                    const who = scopeLabel(rule.scope);
                    return (
                      <div
                        key={rule.id}
                        className="flex items-center justify-between gap-3 rounded-lg border bg-muted/30 p-3"
                      >
                        <div className="min-w-0 space-y-1">
                          <p className="truncate text-sm font-medium" title={who}>
                            {who}
                          </p>
                          <Badge variant={ROLE_BADGES[rule.role] ?? "outline"}>
                            {roleLabel(rule.role)}
                          </Badge>
                        </div>
                        {rule.scope?.type === "user" && (
                          <Button
                            variant="ghost"
                            size="icon-sm"
                            aria-label={`Remove ${rule.scope.value}'s access`}
                            onClick={() => {
                              if (!listedCalendar) return;
                              setMessage(null);
                              setRemoveError(null);
                              setPendingRemove({ calendar: listedCalendar, rule });
                            }}
                            disabled={removing === rule.id}
                          >
                            {removing === rule.id ? (
                              <Loader2 className="animate-spin" />
                            ) : (
                              <Trash2 className="text-danger" />
                            )}
                          </Button>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </CardContent>
          </Card>
        </div>
      </PageBody>

      <ConfirmActionDialog
        open={!!pendingAdd}
        onOpenChange={(o) => {
          if (adding || o) return;
          setPendingAdd(null);
          setAddError(null);
        }}
        title="Grant calendar access"
        summary={`Give ${pendingAdd?.delegate ?? "—"} access to ${pendingAdd?.calendar ?? "—"}'s calendar.`}
        tenant={tenant ? { name: tenant.name, adminEmail: tenant.adminEmail } : null}
        severity={addIsOwner ? "high" : "medium"}
        confirmPhrase={addIsOwner ? pendingAdd?.delegate : undefined}
        confirmLabel={addError ? "Try again" : addIsOwner ? "Grant ownership" : "Grant access"}
        busy={adding}
        changes={[
          { label: "Calendar", after: pendingAdd?.calendar ?? "" },
          {
            label: pendingAdd?.external
              ? "Grant access to (outside your organisation)"
              : "Grant access to",
            after: pendingAdd?.delegate ?? "",
            emphasis: !!pendingAdd?.external,
          },
          {
            label: "Permission level",
            after: roleLabel(pendingAdd?.role ?? ""),
            emphasis: pendingAdd?.role === "owner" || pendingAdd?.role === "writer",
          },
        ]}
        warnings={
          pendingAdd?.external || addIsOwner ? (
            <>
              {pendingAdd?.external && (
                <p className={addIsOwner ? "mb-2" : undefined}>
                  <strong>{pendingAdd.delegate}</strong> is outside your
                  organisation
                  {verifiedDomains === null
                    ? " (or the tenant's domains couldn't be checked)"
                    : ""}
                  : the calendar&apos;s events will be shared with an account
                  your organisation doesn&apos;t control.
                </p>
              )}
              {addIsOwner && (
                <p>
                  An owner can change who the calendar is shared with, transfer
                  it and delete it. Only grant this if {pendingAdd?.delegate}{" "}
                  should have full control.
                </p>
              )}
            </>
          ) : null
        }
        error={addError}
        onConfirm={() => {
          if (pendingAdd) void addAcl(pendingAdd);
        }}
      />

      <ConfirmActionDialog
        open={!!pendingRemove}
        onOpenChange={(o) => {
          if (removing || o) return;
          setPendingRemove(null);
          setRemoveError(null);
        }}
        title="Remove calendar access"
        summary={`${pendingRemove?.rule.scope?.value ?? ""} will lose access to ${pendingRemove?.calendar ?? ""}'s calendar.`}
        tenant={tenant ? { name: tenant.name, adminEmail: tenant.adminEmail } : null}
        severity={pendingRemove?.rule.role === "owner" ? "high" : "medium"}
        confirmPhrase={
          pendingRemove?.rule.role === "owner" ? pendingRemove.rule.scope?.value : undefined
        }
        confirmLabel={removeError ? "Try again" : "Remove access"}
        busy={!!removing}
        changes={[
          { label: "Calendar", after: pendingRemove?.calendar ?? "" },
          {
            label: "Access to remove",
            before: `${pendingRemove?.rule.scope?.value ?? ""} (${roleLabel(pendingRemove?.rule.role ?? "")})`,
            after: "no longer has access",
            emphasis: true,
          },
        ]}
        warnings={
          pendingRemove?.rule.role === "owner" ? (
            <>
              Removing an owner from a secondary calendar with no other owners
              can leave the calendar orphaned. Make sure another owner exists.
            </>
          ) : null
        }
        error={removeError}
        onConfirm={() => {
          if (pendingRemove) void removeAcl(pendingRemove);
        }}
      />
    </>
  );
}
