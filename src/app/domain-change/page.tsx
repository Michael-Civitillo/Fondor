"use client";

import { useState, useEffect, useRef } from "react";
import Link from "next/link";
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
import { Badge } from "@/components/ui/badge";
import { Separator } from "@/components/ui/separator";
import { PageBody, PageHeader } from "@/components/page-header";
import { EmptyState } from "@/components/empty-state";
import { FeedbackAlert } from "@/components/feedback-alert";
import {
  Globe,
  Loader2,
  Search,
  ArrowRight,
  AlertTriangle,
} from "lucide-react";
import { MAY_BE_DONE } from "@/lib/job-request";
import { tfetch, useCurrentTenant } from "@/lib/tenant-client";
import { ConfirmActionDialog } from "@/components/confirm-action-dialog";

interface UserInfo {
  primaryEmail: string;
  name: {
    fullName: string;
    givenName: string;
    familyName: string;
  };
  emails: Array<{
    address: string;
    primary?: boolean;
  }>;
  orgUnitPath: string;
  isAdmin: boolean;
  suspended: boolean;
}

interface DomainInfo {
  domainName: string;
  isPrimary: boolean;
  verified: boolean;
  /** A domain alias: users have addresses there, but can't be moved to it. */
  isAlias?: boolean;
}

export default function DomainChange() {
  const { tenant, id: tenantId } = useCurrentTenant();
  const [email, setEmail] = useState("");
  const [user, setUser] = useState<UserInfo | null>(null);
  const [domains, setDomains] = useState<DomainInfo[]>([]);
  const [selectedDomain, setSelectedDomain] = useState("");
  const [newUsername, setNewUsername] = useState("");
  const [lookingUp, setLookingUp] = useState(false);
  const [loadingDomains, setLoadingDomains] = useState(true);
  // Why this tenant's domains couldn't be listed, when they couldn't.
  const [domainsError, setDomainsError] = useState<string | null>(null);
  const [changing, setChanging] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  // A failed change, shown inside the dialog where the operator is looking
  // rather than on the page behind its overlay.
  const [changeError, setChangeError] = useState<string | null>(null);
  const [message, setMessage] = useState<{
    type: "success" | "error";
    text: string;
  } | null>(null);

  // Live tenant id + lookup sequence for staleness checks in async closures.
  const tenantIdRef = useRef(tenantId);
  tenantIdRef.current = tenantId;
  const lookupSeqRef = useRef(0);
  // Bumped by every change request and by a tenant switch: only the latest
  // request for the current tenant may write its outcome to the page.
  const changeSeqRef = useRef(0);

  useEffect(() => {
    let cancelled = false;
    setLoadingDomains(true);
    // The previous tenant's domains must not be offered under this one —
    // least of all when this tenant's list fails to load.
    setDomains([]);
    setDomainsError(null);
    // A change confirmed (or about to be) under the previous tenant does not
    // belong to this page any more.
    changeSeqRef.current++;
    setChanging(false);
    setConfirmOpen(false);
    setChangeError(null);
    // The looked-up user and picked domain are tenant-scoped: keeping them
    // across a sidebar tenant switch pairs the new tenant's confirm dialog
    // with the old tenant's user (and possibly a domain the new tenant
    // doesn't even have), wasting a typed irreversible-change confirmation.
    lookupSeqRef.current++;
    setLookingUp(false);
    setUser(null);
    setSelectedDomain("");
    setNewUsername("");
    setMessage(null);
    tfetch("/api/admin/domains", {}, tenantId)
      .then((res) => res.json())
      .then((result) => {
        if (cancelled) return;
        if (result.success && Array.isArray(result.data)) {
          setDomains(result.data);
        } else {
          setDomainsError(result.error || "Failed to list domains");
        }
      })
      .catch(() => {
        if (!cancelled) setDomainsError("Could not reach the server.");
      })
      .finally(() => {
        if (!cancelled) setLoadingDomains(false);
      });
    return () => {
      cancelled = true;
    };
  }, [tenantId]);

  const lookupUser = async () => {
    if (!email.trim()) return;
    // Staleness guard: out-of-order lookup responses (or one from before a
    // tenant switch) must not repopulate the card — the user shown here feeds
    // a typed confirmation for an irreversible primary-email change.
    const seq = ++lookupSeqRef.current;
    const pinnedTenantId = tenantId;
    setLookingUp(true);
    setMessage(null);
    setUser(null);

    try {
      const res = await tfetch(
        `/api/admin/user?email=${encodeURIComponent(email.trim())}`,
        {},
        pinnedTenantId
      );
      const result = await res.json();
      if (seq !== lookupSeqRef.current || tenantIdRef.current !== pinnedTenantId) {
        return;
      }

      if (result.success && result.data) {
        setUser(result.data);
        const username = result.data.primaryEmail.split("@")[0];
        setNewUsername(username);
      } else {
        setMessage({
          type: "error",
          text: result.error || "User not found",
        });
      }
    } catch {
      if (seq === lookupSeqRef.current) {
        setMessage({ type: "error", text: "Could not reach the server." });
      }
    } finally {
      if (seq === lookupSeqRef.current) setLookingUp(false);
    }
  };

  const changeDomain = async () => {
    if (!user || !selectedDomain) return;
    const seq = ++changeSeqRef.current;
    // Pin tenantId to whatever was active when the dialog was confirmed.
    // If the user (or another tab) switches tenants between confirm and
    // request-completion, we still target the tenant they saw in the dialog
    // — and the answer is not written into the other tenant's page.
    const pinnedTenantId = tenantId;
    const isCurrent = () =>
      changeSeqRef.current === seq && tenantIdRef.current === pinnedTenantId;
    setChanging(true);
    setMessage(null);
    setChangeError(null);

    try {
      const res = await tfetch(
        "/api/admin/change-domain",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            currentEmail: user.primaryEmail,
            newDomain: selectedDomain,
            newUsername: newUsername || undefined,
            // Server-side typed confirmation — must equal currentEmail.
            confirm: user.primaryEmail,
          }),
        },
        pinnedTenantId
      );
      const result = await res.json();
      if (!isCurrent()) return;

      if (result.success) {
        const verified = result.data?.verifiedNewPrimary;
        setMessage({
          type: "success",
          text: `Google now reports the primary email as ${verified}. The old address is kept as an alias.`,
        });
        setUser({
          ...user,
          primaryEmail: verified || result.data?.newEmail || user.primaryEmail,
        });
        setEmail(verified || result.data?.newEmail || user.primaryEmail);
        setConfirmOpen(false);
      } else {
        setChangeError(result.error || "Failed to change domain");
      }
    } catch {
      if (!isCurrent()) return;
      setChangeError(MAY_BE_DONE);
    } finally {
      if (isCurrent()) setChanging(false);
    }
  };

  const currentDomain = user?.primaryEmail.split("@")[1] || "";
  const previewEmail = `${newUsername || user?.primaryEmail.split("@")[0] || "user"}@${selectedDomain || "domain.com"}`;

  // A domain alias is never a destination: every user already has an address
  // there, and Google does not allow a primary email on one.
  const availableDomains = domains.filter(
    (d) => d.domainName !== currentDomain && d.verified && !d.isAlias
  );

  // The same line wherever the domain list is still on its way.
  const loadingDomainsLine = (
    <p className="flex items-center gap-2 text-sm text-muted-foreground">
      <Loader2 className="size-4 animate-spin" />
      Loading domains…
    </p>
  );

  return (
    <>
      <PageHeader
        title="Domain Change"
        description="Move a user's primary email address to another of your domains, keeping the old address as an alias."
      />

      <PageBody>
        <FeedbackAlert message={message} />
        <FeedbackAlert
          message={
            domainsError
              ? {
                  type: "error",
                  text: `Could not load this tenant's domains: ${domainsError}`,
                }
              : null
          }
        />

        <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
          <Card className="lg:col-span-2">
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <Globe />
                Change a user&apos;s domain
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-6">
              <div className="space-y-2">
                <Label htmlFor="email">User email</Label>
                <div className="flex gap-2">
                  <Input
                    id="email"
                    placeholder="jane@currentdomain.com"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    onKeyDown={(e) =>
                      e.key === "Enter" && !lookingUp && lookupUser()
                    }
                  />
                  <Button
                    variant="secondary"
                    onClick={lookupUser}
                    disabled={!email || lookingUp}
                  >
                    {lookingUp ? <Loader2 className="animate-spin" /> : <Search />}
                    Look up
                  </Button>
                </div>
              </div>

              {user && (
                <>
                  <div className="space-y-3 rounded-lg border bg-muted/30 p-4">
                    <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-2">
                      <div className="min-w-0">
                        <p className="font-medium">{user.name.fullName}</p>
                        <p className="text-sm break-all text-muted-foreground">
                          {user.primaryEmail}
                          {/* The root organisational unit is "/": nothing to show. */}
                          {user.orgUnitPath && user.orgUnitPath !== "/"
                            ? ` · ${user.orgUnitPath}`
                            : ""}
                        </p>
                      </div>
                      {(user.isAdmin || user.suspended) && (
                        <div className="flex gap-2">
                          {user.isAdmin && <Badge variant="info">Admin</Badge>}
                          {user.suspended && (
                            <Badge variant="destructive">Suspended</Badge>
                          )}
                        </div>
                      )}
                    </div>

                    {user.emails && user.emails.length > 1 && (
                      <div>
                        <p className="text-xs font-medium text-muted-foreground">
                          All email addresses
                        </p>
                        <ul className="mt-1 space-y-0.5 text-sm">
                          {user.emails.map((e, i) => (
                            <li key={i} className="break-all">
                              {e.address}
                              {e.primary && (
                                <span className="text-muted-foreground"> (primary)</span>
                              )}
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </div>

                  <Separator />

                  <div className="space-y-4">
                    <div className="space-y-2">
                      <Label>New domain</Label>
                      {loadingDomains ? (
                        loadingDomainsLine
                      ) : domainsError ? (
                        <p className="text-sm text-muted-foreground">
                          No domains to choose from.
                        </p>
                      ) : availableDomains.length === 0 ? (
                        <p className="text-sm text-muted-foreground">
                          This tenant has no other verified domain to move to.
                        </p>
                      ) : (
                        <Select
                          value={selectedDomain}
                          onValueChange={(v) => v && setSelectedDomain(v)}
                        >
                          <SelectTrigger>
                            <SelectValue placeholder="Pick a domain…" />
                          </SelectTrigger>
                          <SelectContent>
                            {availableDomains.map((d) => (
                              <SelectItem
                                key={d.domainName}
                                value={d.domainName}
                              >
                                {d.domainName}
                                {d.isPrimary ? " (tenant primary)" : ""}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      )}
                    </div>

                    <div className="space-y-2">
                      <Label htmlFor="newUsername">
                        Username{" "}
                        <span className="font-normal text-muted-foreground">
                          (optional)
                        </span>
                      </Label>
                      <Input
                        id="newUsername"
                        value={newUsername}
                        onChange={(e) => setNewUsername(e.target.value)}
                        placeholder={user.primaryEmail.split("@")[0]}
                      />
                    </div>

                    {selectedDomain && (
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border-2 border-dashed p-4">
                        <span className="text-sm font-medium break-all text-muted-foreground">
                          {user.primaryEmail}
                        </span>
                        <ArrowRight aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                        <span className="text-sm font-semibold break-all">
                          {previewEmail}
                        </span>
                      </div>
                    )}

                    <Alert variant="warning">
                      <AlertTriangle />
                      <AlertDescription>
                        This cannot be undone from here. To reverse it, use the
                        Admin console.
                      </AlertDescription>
                    </Alert>

                    <Button
                      onClick={() => {
                        setMessage(null);
                        setChangeError(null);
                        setConfirmOpen(true);
                      }}
                      disabled={!selectedDomain}
                    >
                      <Globe />
                      Review &amp; change primary email
                    </Button>
                  </div>
                </>
              )}
            </CardContent>
          </Card>

          {/* A list that failed to load is the banner above, not an empty card. */}
          {!domainsError && (
            <Card className="self-start">
              <CardHeader>
                <CardTitle>Your domains</CardTitle>
              </CardHeader>
              <CardContent>
                {loadingDomains ? (
                  loadingDomainsLine
                ) : domains.length === 0 ? (
                  <EmptyState>
                    No domains found. Check the Admin SDK on the{" "}
                    <Link href="/setup" className="underline underline-offset-2">
                      Setup page
                    </Link>
                    .
                  </EmptyState>
                ) : (
                  <div className="space-y-2">
                    {domains.map((d) => (
                      <div
                        key={d.domainName}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-muted/30 p-3"
                      >
                        <div className="flex min-w-0 items-center gap-2">
                          <Globe aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                          <span className="text-sm font-medium break-all">
                            {d.domainName}
                          </span>
                        </div>
                        <div className="flex gap-1.5">
                          {d.isAlias && <Badge variant="secondary">Alias</Badge>}
                          {d.isPrimary && <Badge variant="info">Primary</Badge>}
                          <Badge variant={d.verified ? "success" : "secondary"}>
                            {d.verified ? "Verified" : "Unverified"}
                          </Badge>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </CardContent>
            </Card>
          )}
        </div>
      </PageBody>

      {user && selectedDomain && (
        <ConfirmActionDialog
          open={confirmOpen}
          onOpenChange={(o) => {
            if (changing) return;
            if (!o) setChangeError(null);
            setConfirmOpen(o);
          }}
          title="Change primary email"
          summary="The user's primary email moves to the new domain. The old address becomes an alias."
          tenant={tenant ? { name: tenant.name, adminEmail: tenant.adminEmail } : null}
          severity="high"
          confirmPhrase={user.primaryEmail}
          confirmLabel={changeError ? "Try again" : "Change primary email"}
          busy={changing}
          changes={[
            {
              label: "Primary email",
              before: user.primaryEmail,
              after: previewEmail,
              emphasis: true,
            },
            {
              label: "Old address",
              before: user.primaryEmail,
              after: `${user.primaryEmail} (kept as alias)`,
            },
            {
              label: "Sign-in",
              after: `User must sign in with ${previewEmail} from now on`,
            },
          ]}
          warnings={
            <>
              This cannot be undone from here. To reverse it, use the Admin
              console. Make sure the user is not the admin Open Admin is
              impersonating.
            </>
          }
          error={changeError}
          onConfirm={changeDomain}
        />
      )}
    </>
  );
}
