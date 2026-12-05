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
import { Button } from "@/components/ui/button";
import { PageBody, PageHeader } from "@/components/page-header";
import { FeedbackAlert } from "@/components/feedback-alert";
import { AiSummary } from "@/components/ai-summary";
import { CoverageNote, readCoverage, type Coverage } from "@/components/coverage-note";
import { Search, Loader2, Shield, FileText } from "lucide-react";
import { tfetch, useCurrentTenant } from "@/lib/tenant-client";

export default function Audit() {
  const { id: tenantId } = useCurrentTenant();
  const [user, setUser] = useState("");
  const [loading, setLoading] = useState(false);
  const [summary, setSummary] = useState("");
  // The user the displayed report actually belongs to. The header must not
  // render the live input — typing the NEXT audit's address would relabel the
  // still-displayed findings as someone else's.
  const [summaryUser, setSummaryUser] = useState("");
  // What the report could not cover, from the server, not from the model.
  const [gaps, setGaps] = useState<Coverage | null>(null);
  const [message, setMessage] = useState<{
    type: "success" | "error";
    text: string;
  } | null>(null);

  // Live tenant id for staleness checks inside async closures.
  const tenantIdRef = useRef(tenantId);
  tenantIdRef.current = tenantId;

  // A report belongs to the tenant it was run against: clear it on a switch so
  // tenant A's findings never sit under tenant B's sidebar pill.
  useEffect(() => {
    setSummary("");
    setSummaryUser("");
    setGaps(null);
    setMessage(null);
  }, [tenantId]);

  const runAudit = async () => {
    if (!user.trim()) return;
    setLoading(true);
    setSummary("");
    setGaps(null);
    setMessage(null);
    const pinnedTenantId = tenantId;

    try {
      const res = await tfetch(
        "/api/ai/audit",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ user: user.trim() }),
        },
        pinnedTenantId
      );
      const result = await res.json();
      if (tenantIdRef.current !== pinnedTenantId) return;

      if (result.success) {
        setSummary(result.data.summary);
        setSummaryUser(result.data.user || user.trim());
        setGaps(readCoverage(result.data));
      } else {
        setMessage({
          type: "error",
          text: result.error || "The audit failed.",
        });
      }
    } catch {
      setMessage({ type: "error", text: "Could not reach the server." });
    } finally {
      setLoading(false);
    }
  };

  return (
    <>
      <PageHeader
        title="User Audit"
        description="An AI summary of one user's mail delegates, calendar sharing and forwarding, with anything that looks risky."
      />

      <PageBody width="narrow">
        <FeedbackAlert message={message} />

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Shield />
              Audit a user
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="user">User to audit</Label>
              <div className="flex gap-2">
                <Input
                  id="user"
                  placeholder="user@yourdomain.com"
                  value={user}
                  onChange={(e) => setUser(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && !loading && runAudit()}
                />
                <Button onClick={runAudit} disabled={!user.trim() || loading}>
                  <Search />
                  Run audit
                </Button>
              </div>
            </div>

            {loading && (
              <p
                role="status"
                className="flex items-center gap-2 text-sm text-muted-foreground"
              >
                <Loader2 className="size-4 shrink-0 animate-spin" />
                Reading their Gmail and Calendar settings, then writing the
                report…
              </p>
            )}
          </CardContent>
        </Card>

        {summary && (
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <FileText />
                Report for {summaryUser}
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <CoverageNote gaps={gaps} />
              {/* AiSummary carries the "advisory, verify it" callout itself. */}
              <AiSummary text={summary} />
            </CardContent>
          </Card>
        )}
      </PageBody>
    </>
  );
}
