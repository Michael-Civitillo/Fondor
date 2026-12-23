"use client";

import { useState, useEffect } from "react";
import {
  Card,
  CardContent,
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
import { Alert, AlertDescription } from "@/components/ui/alert";
import { PageBody, PageHeader } from "@/components/page-header";
import { FeedbackAlert } from "@/components/feedback-alert";
import {
  ArrowRightLeft,
  ArrowRight,
  AlertTriangle,
} from "lucide-react";
import { MAY_BE_DONE } from "@/lib/job-request";
import { tfetch, useCurrentTenant } from "@/lib/tenant-client";
import { ConfirmActionDialog } from "@/components/confirm-action-dialog";

/** What happens to a message in the source mailbox once it has been forwarded. */
const ACTION_LABELS: Record<string, string> = {
  keep: "Stays in the inbox",
  archive: "Is archived",
  trash: "Is moved to the bin",
  markRead: "Is marked as read",
};

export default function EmailTransfer() {
  const { tenant, id: tenantId } = useCurrentTenant();
  const [sourceUser, setSourceUser] = useState("");
  const [targetUser, setTargetUser] = useState("");
  const [action, setAction] = useState("keep");
  // A failed request is shown in the dialog that made it.
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [verifiedDomains, setVerifiedDomains] = useState<string[]>([]);
  // Whether the verified-domain set actually loaded. If it didn't, we can't
  // tell internal from external, so we must treat the target as external
  // (fail-safe) — the server fails closed the same way and would otherwise
  // reject with a confirmExternal instruction the UI never surfaced.
  const [domainsKnown, setDomainsKnown] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState<{
    type: "success" | "error";
    text: string;
  } | null>(null);

  useEffect(() => {
    // A dialog opened for one tenant must not stay open and be confirmed for
    // another, and what the last one said is about the tenant it was in.
    setConfirmOpen(false);
    setDialogError(null);
    setMessage(null);
    let cancelled = false;
    setDomainsKnown(false);
    tfetch("/api/admin/domains", {}, tenantId)
      .then((r) => r.json())
      .then((data) => {
        if (cancelled) return;
        if (data.success && Array.isArray(data.data)) {
          setVerifiedDomains(
            data.data
              .filter(
                (d: { verified: boolean; domainName: string }) => d.verified
              )
              .map((d: { domainName: string }) => d.domainName.toLowerCase())
          );
          setDomainsKnown(true);
        } else {
          setVerifiedDomains([]);
          setDomainsKnown(false);
        }
      })
      .catch(() => {
        if (!cancelled) setDomainsKnown(false);
      });
    return () => {
      cancelled = true;
    };
  }, [tenantId]);

  const targetDomain = targetUser.includes("@")
    ? targetUser.split("@")[1].toLowerCase()
    : "";
  // Treat the target as external if it's outside the verified set OR if we
  // couldn't load the set (fail-safe): either way we send confirmExternal and
  // escalate the dialog, so a real external transfer is never silently blocked.
  const isExternal =
    !!targetDomain &&
    (!domainsKnown || !verifiedDomains.includes(targetDomain));

  const transferEmail = async () => {
    if (!sourceUser || !targetUser) return;
    setLoading(true);
    setMessage(null);
    setDialogError(null);

    try {
      const res = await tfetch(
        "/api/gws/email-transfer",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            sourceUser,
            targetUser,
            action,
            confirmExternal: isExternal ? targetUser : undefined,
          }),
        },
        tenantId
      );
      const result = await res.json();

      if (result.success) {
        setMessage({
          type: "success",
          text: `New mail to ${sourceUser} is now forwarded to ${targetUser}.`,
        });
        setConfirmOpen(false);
      } else {
        setDialogError(result.error || "Forwarding could not be set up.");
      }
    } catch {
      setDialogError(MAY_BE_DONE);
    } finally {
      setLoading(false);
    }
  };

  return (
    <>
      <PageHeader
        title="Email Transfer"
        description="Forward one user's incoming mail to another, for a leaver or a change of role."
      />

      <PageBody width="narrow">
        <FeedbackAlert message={message} />

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <ArrowRightLeft />
              Set up forwarding
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-6">
            <div className="flex items-end gap-4">
              <div className="flex-1 space-y-2">
                <Label htmlFor="source">Forward from</Label>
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
                <Label htmlFor="target">Forward to</Label>
                <Input
                  id="target"
                  placeholder="receiving@yourdomain.com"
                  value={targetUser}
                  onChange={(e) => setTargetUser(e.target.value)}
                />
              </div>
            </div>

            <div className="space-y-2">
              <Label htmlFor="after-forwarding">The original message</Label>
              <Select
                value={action}
                onValueChange={(v) => v && setAction(v)}
                items={ACTION_LABELS}
              >
                <SelectTrigger id="after-forwarding">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {Object.entries(ACTION_LABELS).map(([value, label]) => (
                    <SelectItem key={value} value={value}>
                      {label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            {isExternal && (
              <Alert variant="destructive">
                <AlertTriangle />
                <AlertDescription>
                  <strong>{targetDomain}</strong> is not one of this
                  tenant&apos;s verified domains. Forwarding mail outside the
                  organisation can leak data.
                </AlertDescription>
              </Alert>
            )}

            <p className="text-sm text-muted-foreground">
              Only new mail is forwarded. Mail already in the mailbox stays
              where it is.
            </p>

            <Button
              onClick={() => {
                setMessage(null);
                setDialogError(null);
                setConfirmOpen(true);
              }}
              disabled={!sourceUser || !targetUser}
            >
              <ArrowRightLeft />
              Review &amp; set up forwarding
            </Button>
          </CardContent>
        </Card>
      </PageBody>

      {sourceUser && targetUser && (
        <ConfirmActionDialog
          open={confirmOpen}
          onOpenChange={(o) => !loading && setConfirmOpen(o)}
          title="Set up forwarding"
          summary={`All new mail to ${sourceUser} will be forwarded to ${targetUser}.`}
          tenant={tenant ? { name: tenant.name, adminEmail: tenant.adminEmail } : null}
          severity={isExternal ? "high" : "medium"}
          confirmPhrase={isExternal ? targetUser : undefined}
          confirmLabel={
            dialogError
              ? "Try again"
              : isExternal
                ? "Forward outside the organisation"
                : "Set up forwarding"
          }
          busy={loading}
          error={dialogError}
          changes={[
            { label: "Forward from", after: sourceUser },
            {
              label: "Forward to",
              after: targetUser,
              emphasis: isExternal,
            },
            {
              label: "The original message",
              after: ACTION_LABELS[action] ?? action,
            },
            {
              label: "Applies to",
              after: "New mail only. To move existing mail, use the data migration service in the Admin console.",
            },
          ]}
          warnings={
            isExternal ? (
              <>
                <strong>{targetDomain}</strong> is outside this tenant&apos;s
                verified domains: every future message to {sourceUser} will
                leave the organisation. Type the address to confirm.
              </>
            ) : null
          }
          onConfirm={transferEmail}
        />
      )}
    </>
  );
}
