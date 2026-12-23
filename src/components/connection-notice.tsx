"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { AlertTriangle, ArrowRight, ExternalLink, PlugZap } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { checkedAgo, useConnection } from "@/lib/connection-client";
import { describeDiagnosis } from "@/lib/connection-diagnosis";
import { apiLibraryLink } from "@/lib/google-links";
import {
  PAGE_NEEDS,
  PAGES_WITHOUT_GOOGLE,
  pageVerdict,
  unmetLabels,
  type UnmetNeed,
} from "@/lib/page-permissions";
import { apiForScope, REQUIRED_APIS } from "@/lib/required-scopes";
import { useCurrentTenant, useTenantList } from "@/lib/tenant-client";

/**
 * Above every page that works through Google: what is known to stop it
 * working for the tenant the admin is on, before they fill anything in.
 *
 * It only speaks from knowledge. No tenant and nothing in the environment
 * is known; a permission the tenant's set leaves out is known; a permission
 * the last connection check found refused is known, with its age. Anything
 * else (never checked, status not loaded, the fetch failed) shows nothing:
 * a wrong warning on a working page is worse than none.
 */

function list(words: string[]): string {
  if (words.length <= 1) return words.join("");
  return `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`;
}

function FixLink({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    <Link href={href} className="inline-flex items-center gap-1 font-medium">
      {children}
      <ArrowRight className="size-3.5" />
    </Link>
  );
}

function PartList({ parts }: { parts: UnmetNeed[] }) {
  return (
    <ul className="mt-1 space-y-0.5">
      {parts.map((p) => (
        <li key={`${p.part}-${p.labels.join()}`}>
          {p.part}: needs {list(p.labels)}.
        </li>
      ))}
    </ul>
  );
}

export function ConnectionNotice() {
  const pathname = usePathname();
  const connection = useConnection();
  const tenants = useTenantList();
  const { tenant } = useCurrentTenant();

  if (PAGES_WITHOUT_GOOGLE.has(pathname)) return null;
  if (connection.status !== "loaded" || tenants.status !== "loaded") return null;
  const needs = PAGE_NEEDS[pathname];
  const pageName = needs?.title ?? "This page";

  // Nothing to connect with at all.
  if (connection.source === "none" && tenants.tenants.length === 0) {
    return (
      <Alert variant="info" className="mb-6" data-testid="connection-notice">
        <PlugZap />
        <AlertTitle>Open Admin is not connected to Google Workspace yet</AlertTitle>
        <AlertDescription>
          {pageName} has nothing to work on until it is. The setup guide takes
          about ten minutes.{" "}
          <FixLink href="/setup">Open the setup guide</FixLink>
        </AlertDescription>
      </Alert>
    );
  }

  if (!needs || connection.source !== "tenant") return null;
  const health = connection.health;
  const tenantName = tenant?.name ?? "this tenant";
  const when = health ? checkedAgo(health.checkedAt) : "";

  // The whole connection is down: one cause, one fix, whatever the page.
  if (
    health &&
    (health.error ||
      ["not-delegated", "admin-email", "key-rejected", "clock", "unreachable", "key-file", "unknown"].includes(
        health.diagnosis
      ))
  ) {
    const text = describeDiagnosis(health.diagnosis, {
      total: health.granted.length + health.missing.length,
      missing: health.missing.length,
      adminEmail: health.adminEmail,
    });
    return (
      <Alert variant="destructive" className="mb-6" data-testid="connection-notice">
        <AlertTriangle />
        <AlertTitle>
          {pageName} will not work for {tenantName}: {lowerFirst(text.title)}
        </AlertTitle>
        <AlertDescription>
          {text.advice} That was the result of the connection check {when}.{" "}
          <FixLink href="/tenants">Fix it on the Tenants page</FixLink>
        </AlertDescription>
      </Alert>
    );
  }

  const verdict = pageVerdict(pathname, connection.permissionSet, health);

  // The admin address is an ordinary user: every directory call is refused.
  if (health?.adminRole === "none" && !verdict?.page.length) {
    return (
      <Alert variant="destructive" className="mb-6" data-testid="connection-notice">
        <AlertTriangle />
        <AlertTitle>
          {health.adminEmail} is not an administrator in {tenantName}
        </AlertTitle>
        <AlertDescription>
          Google refuses admin requests made as an ordinary user, so{" "}
          {pageName} will not work. Change the tenant&apos;s admin email to a
          super admin.{" "}
          <FixLink href="/tenants">Open the Tenants page</FixLink>
        </AlertDescription>
      </Alert>
    );
  }

  // An API this page goes through is switched off in the key's project.
  const pageApis = new Set(
    needs.needs.filter((n) => !n.part).flatMap((n) => n.scopes.map(apiForScope))
  );
  const off = (health?.apis ?? []).filter((a) => a.state === "disabled" && pageApis.has(a.id));
  if (off.length > 0 && !verdict?.page.length) {
    const names = off.map((a) => REQUIRED_APIS.find((r) => r.id === a.id)?.name ?? a.id);
    return (
      <Alert variant="destructive" className="mb-6" data-testid="connection-notice">
        <AlertTriangle />
        <AlertTitle>
          {list(names)} {off.length === 1 ? "is" : "are"} switched off in the
          key&apos;s Google Cloud project
        </AlertTitle>
        <AlertDescription>
          {pageName} goes through {off.length === 1 ? "it" : "them"}. That was
          the result of the connection check {when}. Enable{" "}
          {off.map((a, i) => (
            <span key={a.id}>
              {i > 0 && ", "}
              <a
                href={apiLibraryLink(a.id, health?.projectId)}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 font-medium"
              >
                {names[i]}
                <ExternalLink className="size-3" />
              </a>
            </span>
          ))}
          , then check the connection again on the{" "}
          <Link href="/tenants" className="font-medium">
            Tenants page
          </Link>
          .
        </AlertDescription>
      </Alert>
    );
  }

  if (!verdict) return null;

  if (verdict.page.length > 0) {
    const bySet = verdict.page.some((n) => n.why === "set");
    const labels = unmetLabels(verdict.page);
    return (
      <Alert
        variant={bySet ? "info" : "destructive"}
        className="mb-6"
        data-testid="connection-notice"
      >
        <AlertTriangle />
        <AlertTitle>
          {bySet
            ? `${verdict.title} is not part of what ${tenantName} is set up for`
            : `${verdict.title} will not work for ${tenantName} yet`}
        </AlertTitle>
        <AlertDescription>
          {bySet ? (
            <>
              {tenantName} uses the audits-only permissions, which leave out{" "}
              {list(labels)}. To use this page, authorise the full list in
              Google and switch the tenant to Everything.{" "}
              <FixLink href="/tenants">Open the Tenants page</FixLink>
            </>
          ) : (
            <>
              The connection check {when} found Google has not authorised{" "}
              {list(labels)} for this service account.{" "}
              <FixLink href="/tenants">Add {labels.length === 1 ? "it" : "them"} from the Tenants page</FixLink>
            </>
          )}
        </AlertDescription>
      </Alert>
    );
  }

  return (
    <Alert variant="warning" className="mb-6" data-testid="connection-notice">
      <AlertTriangle />
      <AlertTitle>
        {verdict.parts.length === 1 ? "One part" : "Parts"} of {verdict.title}{" "}
        will not work for {tenantName}
      </AlertTitle>
      <AlertDescription>
        <PartList parts={verdict.parts} />
        <div className="mt-1.5">
          {verdict.parts.every((p) => p.why === "set")
            ? "The audits-only permissions leave these out. "
            : `From the connection check ${when}. `}
          <FixLink href="/tenants">Open the Tenants page</FixLink>
        </div>
      </AlertDescription>
    </Alert>
  );
}

function lowerFirst(text: string): string {
  // "Google ..." and "The ..." read fine after a colon either way; only a
  // leading "The" is worth lowering.
  return text.startsWith("The ") ? `the ${text.slice(4)}` : text;
}
