"use client";

import { useEffect } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import {
  AlertTriangle,
  ArrowRight,
  ExternalLink,
  Loader2,
  PlugZap,
  RefreshCw,
  Sparkles,
} from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  checkedAgo,
  refreshConnection,
  runConnectionCheck,
  useConnection,
} from "@/lib/connection-client";
import { describeDiagnosis, isPassingFault } from "@/lib/connection-diagnosis";
import { apiLibraryLink } from "@/lib/google-links";
import {
  apiName,
  checkFacts,
  PAGE_NEEDS,
  PAGES_NEEDING_AI,
  PAGES_WITHOUT_GOOGLE,
  pageVerdict,
  unmetLabels,
  type UnmetNeed,
  type UnmetWhy,
} from "@/lib/page-permissions";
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
 *
 * And knowledge ages. A fault of the moment, such as no connection to
 * Google, is shown while it is fresh and then dropped: the check that found
 * it says nothing about now.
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

function PartList({ parts, adminEmail }: { parts: UnmetNeed[]; adminEmail: string }) {
  const reason = (p: UnmetNeed): string => {
    if (p.why === "api") {
      const names = (p.apis ?? []).map(apiName);
      return `the ${list(names)} ${names.length === 1 ? "is" : "are"} switched off in the key's Google Cloud project`;
    }
    if (p.why === "admin") return `Google does not accept ${adminEmail} as an administrator`;
    return `needs ${list(p.labels)}`;
  };
  return (
    <ul className="mt-1 space-y-0.5">
      {parts.map((p) => (
        <li key={p.part}>
          {p.part}: {reason(p)}.
        </li>
      ))}
    </ul>
  );
}

/** Which reason to give first when a page has several, most basic first. */
const REASONS: readonly UnmetWhy[] = ["set", "missing", "api", "admin"];

export function ConnectionNotice() {
  const pathname = usePathname();
  const connection = useConnection();
  const tenants = useTenantList();
  const { tenant } = useCurrentTenant();

  // What was known when the last page opened may have changed since.
  useEffect(() => {
    refreshConnection();
  }, [pathname]);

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

  if (needs && PAGES_NEEDING_AI.has(pathname) && !connection.ai) {
    return (
      <Alert variant="info" className="mb-6" data-testid="connection-notice">
        <Sparkles />
        <AlertTitle>{pageName} needs a Gemini API key</AlertTitle>
        <AlertDescription>
          It has the AI write its report, and no key is set.{" "}
          {connection.source === "tenant" ? (
            <FixLink href="/tenants">Add one on the Tenants page</FixLink>
          ) : (
            <>Set GOOGLE_GENERATIVE_AI_API_KEY on the server and restart it.</>
          )}
        </AlertDescription>
      </Alert>
    );
  }

  if (!needs || connection.source !== "tenant") return null;
  const health = connection.health;
  const facts = checkFacts(health);
  const tenantName = tenant?.name ?? "this tenant";
  const when = health ? checkedAgo(health.checkedAt) : "";

  // The connection as a whole failed: one cause, one fix, whatever the page.
  if (health && !facts) {
    const passing = isPassingFault(health.diagnosis);
    if (!passing || !connection.stale) {
      const text = describeDiagnosis(health.diagnosis, {
        total: health.granted.length + health.missing.length + health.unclear.length,
        missing: health.missing.length,
        unclear: health.unclear.length,
        adminEmail: health.adminEmail,
      });
      return (
        <Alert
          variant={passing ? "warning" : "destructive"}
          className="mb-6"
          data-testid="connection-notice"
        >
          <AlertTriangle />
          <AlertTitle>
            {passing
              ? `${text.title} (checked ${when})`
              : `${pageName} will not work for ${tenantName}: ${lowerFirst(text.title)}`}
          </AlertTitle>
          <AlertDescription>
            {text.advice}{" "}
            {passing
              ? `${pageName} will not work while that lasts. `
              : `That was the result of the connection check ${when}. `}
            <FixLink href="/tenants">
              {passing ? "See the details on the Tenants page" : "Fix it on the Tenants page"}
            </FixLink>
            {connection.tenantId && (
              <div className="mt-2">
                <Button
                  variant="outline"
                  size="xs"
                  disabled={connection.checking}
                  onClick={() => void runConnectionCheck(connection.tenantId as string)}
                  data-testid="notice-recheck"
                >
                  {connection.checking ? <Loader2 className="animate-spin" /> : <RefreshCw />}
                  {connection.checking ? "Checking…" : "Check again"}
                </Button>
              </div>
            )}
          </AlertDescription>
        </Alert>
      );
    }
  }

  const verdict = pageVerdict(pathname, connection.permissionSet, facts);
  if (!verdict) return null;
  const adminEmail = health?.adminEmail ?? "the admin address";

  if (verdict.page.length > 0) {
    const why = REASONS.find((r) => verdict.page.some((n) => n.why === r)) as UnmetWhy;
    const unmet = verdict.page.filter((n) => n.why === why);
    const labels = unmetLabels(unmet);

    if (why === "set") {
      return (
        <Alert variant="info" className="mb-6" data-testid="connection-notice">
          <AlertTriangle />
          <AlertTitle>
            {verdict.title} is not part of what {tenantName} is set up for
          </AlertTitle>
          <AlertDescription>
            {tenantName} uses the audits-only permissions, which leave out{" "}
            {list(labels)}. To use this page, authorise the full list in Google
            and switch the tenant to Everything.{" "}
            <FixLink href="/tenants">Open the Tenants page</FixLink>
          </AlertDescription>
        </Alert>
      );
    }

    if (why === "missing") {
      return (
        <Alert variant="destructive" className="mb-6" data-testid="connection-notice">
          <AlertTriangle />
          <AlertTitle>
            {verdict.title} will not work for {tenantName} yet
          </AlertTitle>
          <AlertDescription>
            The connection check {when} found Google has not authorised{" "}
            {list(labels)} for this service account.{" "}
            <FixLink href="/tenants">
              Add {labels.length === 1 ? "it" : "them"} from the Tenants page
            </FixLink>
          </AlertDescription>
        </Alert>
      );
    }

    if (why === "api") {
      const off = [...new Set(unmet.flatMap((n) => n.apis ?? []))];
      return (
        <Alert variant="destructive" className="mb-6" data-testid="connection-notice">
          <AlertTriangle />
          <AlertTitle>
            {list(off.map(apiName))} {off.length === 1 ? "is" : "are"} switched
            off in the key&apos;s Google Cloud project
          </AlertTitle>
          <AlertDescription>
            {pageName} goes through {off.length === 1 ? "it" : "them"}. That was
            the result of the connection check {when}. Enable{" "}
            {off.map((id, i) => (
              <span key={id}>
                {i > 0 && ", "}
                <a
                  href={apiLibraryLink(id, health?.projectId)}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 font-medium"
                >
                  {apiName(id)}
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

    return (
      <Alert variant="destructive" className="mb-6" data-testid="connection-notice">
        <AlertTriangle />
        <AlertTitle>
          Google does not accept {adminEmail} as an administrator of {tenantName}
        </AlertTitle>
        <AlertDescription>
          It is an ordinary user, or its admin role can&apos;t read users.{" "}
          {pageName} makes its requests as this address, so expect Google to
          refuse them. Change the tenant&apos;s admin email to a super admin.{" "}
          <FixLink href="/tenants">Open the Tenants page</FixLink>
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
        <PartList parts={verdict.parts} adminEmail={adminEmail} />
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
