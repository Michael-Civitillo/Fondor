"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { buttonVariants } from "@/components/ui/button";
import { PageBody, PageHeader } from "@/components/page-header";
import { ConfigBackupPanel } from "@/components/config-backup-panel";
import { UpdateSettingsPanel } from "@/components/update-settings-panel";
import { SSO_PROVIDER_PRESETS, type PublicSsoConfig } from "@/lib/sso-types";
import { cn } from "@/lib/utils";
import {
  AlertTriangle,
  Archive,
  ArrowRight,
  ArrowUpCircle,
  KeyRound,
  Loader2,
} from "lucide-react";

/** What is known about single sign-on: nothing yet, the answer, or no answer. */
type SsoStatus =
  | { kind: "loading" }
  | { kind: "loaded"; config: PublicSsoConfig | null; disabledByEnv: boolean }
  | { kind: "failed" };

/**
 * App-level settings: the state of single sign-on, configuration backup for
 * moving the app between servers, and updates. Workspace-side setup lives on
 * /setup and /tenants, and single sign-on is configured on /sso; this page is
 * about the app itself.
 */
export default function SettingsPage() {
  const [status, setStatus] = useState<SsoStatus>({ kind: "loading" });

  useEffect(() => {
    let cancelled = false;
    fetch("/api/config")
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (cancelled) return;
        setStatus(
          d
            ? {
                kind: "loaded",
                config: (d.sso as PublicSsoConfig | null) ?? null,
                disabledByEnv: d.ssoDisabledByEnv === true,
              }
            : { kind: "failed" }
        );
      })
      .catch(() => {
        if (!cancelled) setStatus({ kind: "failed" });
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const sso = status.kind === "loaded" ? status.config : null;
  const ssoDisabledByEnv = status.kind === "loaded" && status.disabledByEnv;
  const preset = sso ? SSO_PROVIDER_PRESETS[sso.provider] : null;
  const ssoLive = !!sso?.enabled && !ssoDisabledByEnv;

  return (
    <>
      <PageHeader
        title="App Settings"
        description="Single sign-on, configuration backup and updates for this copy of Open Admin."
      />

      <PageBody width="narrow">
        {ssoDisabledByEnv && (
          <Alert variant="warning">
            <AlertTriangle />
            <AlertDescription>
              <code className="font-mono">APP_SSO_DISABLED=true</code> is set on
              the server: single sign-on is off and password sign-in is on,
              whatever is configured. Remove it once the identity provider
              works again.
            </AlertDescription>
          </Alert>
        )}

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <KeyRound />
              Single sign-on
            </CardTitle>
          </CardHeader>
          <CardContent className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex min-w-0 flex-wrap items-center gap-2 text-sm">
              {status.kind === "loading" ? (
                <Loader2
                  aria-label="Loading"
                  className="size-4 animate-spin text-muted-foreground"
                />
              ) : status.kind === "failed" ? (
                <span className="text-muted-foreground">
                  Its status could not be loaded.
                </span>
              ) : sso ? (
                <>
                  <span className="font-medium">{preset?.label ?? sso.provider}</span>
                  <Badge
                    variant={
                      ssoLive ? "success" : ssoDisabledByEnv ? "warning" : "secondary"
                    }
                  >
                    {ssoLive
                      ? "Enabled"
                      : ssoDisabledByEnv
                      ? "Disabled by server"
                      : "Disabled"}
                  </Badge>
                  {!sso.passwordLoginEnabled && (
                    <span className="text-muted-foreground">
                      Password sign-in off
                    </span>
                  )}
                </>
              ) : (
                <span className="text-muted-foreground">
                  Not set up. Admins sign in with the shared password.
                </span>
              )}
            </div>
            <Link
              href="/sso"
              className={cn(buttonVariants({ variant: "outline", size: "sm" }))}
            >
              Open Single Sign-On
              <ArrowRight />
            </Link>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Archive />
              Configuration backup
            </CardTitle>
            <CardDescription>
              Save everything configured here (single sign-on, tenants and their
              service account keys) to a file, and restore it on another server.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <ConfigBackupPanel />
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <ArrowUpCircle />
              Updates
            </CardTitle>
          </CardHeader>
          <CardContent>
            <UpdateSettingsPanel />
          </CardContent>
        </Card>
      </PageBody>
    </>
  );
}
