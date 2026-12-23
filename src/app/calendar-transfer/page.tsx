"use client";

import { useEffect, useState } from "react";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Button } from "@/components/ui/button";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { PageBody, PageHeader } from "@/components/page-header";
import { Checkbox } from "@/components/ui/checkbox";
import { FeedbackAlert } from "@/components/feedback-alert";
import {
  ArrowRightLeft,
  ArrowRight,
  AlertTriangle,
} from "lucide-react";
import { MAY_BE_DONE } from "@/lib/job-request";
import { tfetch, useCurrentTenant } from "@/lib/tenant-client";
import { ConfirmActionDialog, type DiffRow } from "@/components/confirm-action-dialog";

export default function CalendarTransfer() {
  const { tenant, id: tenantId } = useCurrentTenant();
  const [sourceUser, setSourceUser] = useState("");
  const [targetUser, setTargetUser] = useState("");
  const [calendarId, setCalendarId] = useState("");
  const [removeSourceAccess, setRemoveSourceAccess] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  // A failed transfer is shown in the dialog that started it.
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  // Tenant's verified domains, for detecting an external target. null = not yet
  // loaded / lookup failed → treat targets as external (fail-safe), matching the
  // server's fail-closed guard so we always send the required confirmExternal.
  const [verifiedDomains, setVerifiedDomains] = useState<string[] | null>(null);
  const [message, setMessage] = useState<{
    type: "success" | "error" | "warning";
    text: string;
  } | null>(null);

  useEffect(() => {
    // Cancelled flag: on a tenant switch the previous tenant's in-flight
    // response must not land after (and overwrite) the new tenant's domains —
    // a stale set could classify an external target as internal and set the
    // dialog severity wrong. The tenantId pin keeps the request itself
    // consistent with the tenant this effect run is for.
    // A dialog opened for one tenant must not stay open and be confirmed for
    // another, and what the last one said is about the tenant it was in.
    setConfirmOpen(false);
    setDialogError(null);
    setMessage(null);
    let cancelled = false;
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

  const effectiveCalendarId = calendarId || sourceUser;
  const targetDomain = targetUser.includes("@")
    ? targetUser.slice(targetUser.indexOf("@") + 1).toLowerCase()
    : "";
  // External if we know the verified set and the domain isn't in it, OR if we
  // couldn't load the set at all (fail-safe — the server enforces this too).
  const targetIsExternal =
    !!targetUser &&
    (verifiedDomains === null || !verifiedDomains.includes(targetDomain));

  const transferCalendar = async () => {
    if (!sourceUser || !targetUser) return;
    setLoading(true);
    setMessage(null);
    setDialogError(null);

    try {
      const res = await tfetch(
        "/api/gws/calendar-transfer",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            sourceUser,
            targetUser,
            calendarId: effectiveCalendarId,
            removeSourceAccess,
            // Server requires confirmation phrase to equal calendarId when
            // remove is requested. Click-through-the-dialog already gates the
            // intent; we send it server-side too for defence in depth.
            removeConfirmation: removeSourceAccess
              ? effectiveCalendarId
              : undefined,
            // Granting ownership to a target outside the tenant's verified
            // domains requires explicit confirmation server-side.
            confirmExternal: targetIsExternal ? targetUser : undefined,
          }),
        },
        tenantId
      );
      const result = await res.json();

      if (result.success) {
        const note = result.data?.note || "Transfer completed";
        // Partial only when we asked for source-access removal and it didn't
        // happen. Matching on the note's prose also flagged every successful
        // default (keep-access) transfer as a warning, making real partial
        // failures indistinguishable from normal success.
        const isPartial = removeSourceAccess && result.data?.removed !== true;
        setMessage({
          type: isPartial ? "warning" : "success",
          text: note,
        });
        setConfirmOpen(false);
      } else {
        setDialogError(result.error || "The transfer failed.");
      }
    } catch {
      setDialogError(MAY_BE_DONE);
    } finally {
      setLoading(false);
    }
  };

  const changes: DiffRow[] = [
    {
      label: "Calendar",
      after: effectiveCalendarId,
    },
    {
      label: "New owner",
      after: `${targetUser} becomes an owner`,
      emphasis: true,
    },
  ];
  if (removeSourceAccess) {
    changes.push({
      label: "Current owner",
      before: `${sourceUser} has access`,
      after: `${sourceUser} loses access, if Google allows it (it refuses for a primary calendar)`,
      emphasis: true,
    });
  } else {
    changes.push({
      label: "Current owner",
      before: `${sourceUser} has access`,
      after: `${sourceUser} keeps it`,
    });
  }

  return (
    <>
      <PageHeader
        title="Calendar Transfer"
        description="Make someone else an owner of a user's calendar, for a leaver or a change of role."
      />

      <PageBody width="narrow">
        <FeedbackAlert message={message} />

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <ArrowRightLeft />
              Transfer a calendar
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-6">
            <div className="flex items-end gap-4">
              <div className="flex-1 space-y-2">
                <Label htmlFor="source">Current owner</Label>
                <Input
                  id="source"
                  placeholder="departing@yourdomain.com"
                  value={sourceUser}
                  onChange={(e) => setSourceUser(e.target.value)}
                />
              </div>
              <div className="pb-2.5">
                <ArrowRight aria-hidden className="size-4 text-muted-foreground" />
              </div>
              <div className="flex-1 space-y-2">
                <Label htmlFor="target">New owner</Label>
                <Input
                  id="target"
                  placeholder="receiving@yourdomain.com"
                  value={targetUser}
                  onChange={(e) => setTargetUser(e.target.value)}
                />
              </div>
            </div>

            <div className="space-y-2">
              <Label htmlFor="calendarId">
                Calendar ID{" "}
                <span className="font-normal text-muted-foreground">
                  (optional)
                </span>
              </Label>
              <Input
                id="calendarId"
                placeholder="The current owner's primary calendar"
                value={calendarId}
                onChange={(e) => setCalendarId(e.target.value)}
              />
            </div>

            <label className="flex cursor-pointer items-start gap-3 rounded-lg border p-4">
              <Checkbox
                checked={removeSourceAccess}
                onChange={(e) => setRemoveSourceAccess(e.target.checked)}
                className="mt-0.5"
              />
              <span className="text-sm">
                <span className="font-medium">
                  Also remove the current owner&apos;s access
                </span>
                <span className="mt-1 block text-xs text-muted-foreground">
                  Otherwise they keep it. Google refuses this for a primary
                  calendar; on any other calendar they lose access at once.
                </span>
              </span>
            </label>

            {removeSourceAccess && (
              <Alert variant="warning">
                <AlertTriangle />
                <AlertDescription>
                  Removing access is hard to undo: only another owner of the
                  calendar can give it back.
                </AlertDescription>
              </Alert>
            )}

            <Button
              onClick={() => {
                setMessage(null);
                setDialogError(null);
                setConfirmOpen(true);
              }}
              disabled={!sourceUser || !targetUser}
            >
              <ArrowRightLeft />
              Review &amp; transfer
            </Button>
          </CardContent>
        </Card>
      </PageBody>

      {sourceUser && targetUser && (
        <ConfirmActionDialog
          open={confirmOpen}
          onOpenChange={(o) => !loading && setConfirmOpen(o)}
          title="Transfer calendar ownership"
          summary={
            removeSourceAccess
              ? `Make ${targetUser} an owner and remove ${sourceUser}'s access.`
              : `Make ${targetUser} an owner. ${sourceUser} keeps their access.`
          }
          tenant={tenant ? { name: tenant.name, adminEmail: tenant.adminEmail } : null}
          severity={removeSourceAccess || targetIsExternal ? "high" : "medium"}
          confirmPhrase={
            targetIsExternal
              ? targetUser
              : removeSourceAccess
                ? effectiveCalendarId
                : undefined
          }
          confirmLabel={
            dialogError
              ? "Try again"
              : removeSourceAccess
                ? "Transfer and remove access"
                : "Transfer"
          }
          busy={loading}
          error={dialogError}
          changes={changes}
          warnings={
            targetIsExternal ? (
              <>
                <strong>{targetUser}</strong> is outside this tenant&apos;s
                verified domains: you are making an outside account an owner
                of this calendar. Type its address to confirm.
              </>
            ) : removeSourceAccess ? (
              <>
                Once {sourceUser} loses access, only another owner of the
                calendar can give it back. Make sure {targetUser} can.
              </>
            ) : null
          }
          onConfirm={transferCalendar}
        />
      )}
    </>
  );
}
