"use client";

import { Fragment, useEffect, useRef, useState } from "react";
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
import { Separator } from "@/components/ui/separator";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { PageBody, PageHeader } from "@/components/page-header";
import { EmptyState } from "@/components/empty-state";
import { FeedbackAlert } from "@/components/feedback-alert";
import { AiSummary } from "@/components/ai-summary";
import { CoverageNote, readCoverage, type Coverage } from "@/components/coverage-note";
import {
  Activity,
  ArrowDown,
  ChevronRight,
  Loader2,
  Search,
  Download,
  Sparkles,
  FileText,
} from "lucide-react";
import { tfetch, useCurrentTenant } from "@/lib/tenant-client";
import { cn } from "@/lib/utils";

interface ActivityEvent {
  time: string;
  actor: string;
  ip: string | null;
  eventType: string;
  eventName: string;
  params?: Record<string, string>;
}

type AppTab = "login" | "admin";

/**
 * Google's names for events and their details ("login_failure",
 * "CHANGE_PASSWORD"), as words: "Login failure", "Change password". The name
 * itself stays in the CSV and in the tooltip.
 */
function readable(raw: string): string {
  const words = raw.replace(/[_\s]+/g, " ").trim().toLowerCase();
  return words ? words[0].toUpperCase() + words.slice(1) : "";
}

function csvCell(c: string): string {
  let v = c;
  // Guard against spreadsheet formula injection when the export is opened
  // in Excel/Sheets: prefix risky leading characters with a quote.
  if (/^[=+\-@\t\r]/.test(v)) v = `'${v}`;
  return v.replace(/"/g, '""');
}

function toCsv(events: ActivityEvent[]): string {
  const header = ["time", "actor", "ip", "eventType", "eventName", "params"];
  const rows = events.map((e) =>
    [
      e.time,
      e.actor,
      e.ip ?? "",
      e.eventType,
      e.eventName,
      e.params ? JSON.stringify(e.params) : "",
    ]
      .map((c) => `"${csvCell(String(c))}"`)
      .join(",")
  );
  return [header.map((c) => `"${csvCell(c)}"`).join(","), ...rows].join("\n");
}

function downloadCsv(filename: string, content: string) {
  const blob = new Blob([content], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  // Released later, not straight after click(): some browsers start reading
  // the blob only after the click handler returns.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export default function ActivityReports() {
  const { id: tenantId } = useCurrentTenant();

  const [tab, setTab] = useState<AppTab>("login");
  const [userFilter, setUserFilter] = useState("");
  const [days, setDays] = useState("7");

  const [events, setEvents] = useState<ActivityEvent[]>([]);
  const [pageToken, setPageToken] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [searched, setSearched] = useState(false);
  const [expanded, setExpanded] = useState<Set<number>>(new Set());

  const [digestDays, setDigestDays] = useState("7");
  const [digest, setDigest] = useState("");
  const [digestMeta, setDigestMeta] = useState("");
  // What the digest could not cover, from the server, not from the model.
  const [digestGaps, setDigestGaps] = useState<Coverage | null>(null);
  const [digestLoading, setDigestLoading] = useState(false);

  const [message, setMessage] = useState<{
    type: "success" | "error";
    text: string;
  } | null>(null);

  const tenantIdRef = useRef(tenantId);
  tenantIdRef.current = tenantId;
  const tabRef = useRef(tab);
  tabRef.current = tab;
  // Monotonic request id: a response only applies while it's the latest
  // events request, so a slow first page can't clobber a newer one.
  const eventsSeqRef = useRef(0);
  // The filters the current listing was fetched with. "Load more" reuses
  // them — a Reports pageToken belongs to the query it came from, so pairing
  // it with live (possibly edited) inputs returns the wrong window. That
  // includes the start of the window: "Load more" sends the startTime the
  // first page used, not the number of days, which the server would turn
  // into a later start a few minutes on.
  const [listedFilters, setListedFilters] = useState<{
    user: string;
    days: number | null;
    startTime: string | null;
    endTime: string | null;
  } | null>(null);

  // Events fetched for tenant A must not survive a switch to tenant B.
  useEffect(() => {
    setEvents([]);
    setPageToken(null);
    setSearched(false);
    setExpanded(new Set());
    setDigest("");
    setDigestMeta("");
    setDigestGaps(null);
    setListedFilters(null);
  }, [tenantId]);

  // Switching between login/admin shows a different data set — clear the list.
  const switchTab = (value: string) => {
    if (value !== "login" && value !== "admin") return;
    setTab(value);
    setEvents([]);
    setPageToken(null);
    setSearched(false);
    setExpanded(new Set());
  };

  const loadEvents = async (append: boolean) => {
    setLoading(true);
    setMessage(null);
    const pinnedTenantId = tenantId;
    const pinnedTab = tab;
    const seq = ++eventsSeqRef.current;
    const d = Number(days);
    const filters =
      append && listedFilters
        ? listedFilters
        : {
            user: userFilter.trim(),
            days: Number.isInteger(d) && d >= 1 ? d : null,
            startTime: null,
            endTime: null,
          };
    try {
      const params = new URLSearchParams({ app: pinnedTab, pageSize: "100" });
      if (filters.user) params.set("user", filters.user);
      if (filters.startTime) params.set("startTime", filters.startTime);
      else if (filters.days !== null) params.set("days", String(filters.days));
      if (filters.endTime) params.set("endTime", filters.endTime);
      if (append && pageToken) params.set("pageToken", pageToken);

      const res = await tfetch(
        `/api/admin/activity?${params.toString()}`,
        {},
        pinnedTenantId
      );
      const result = await res.json();
      if (tenantIdRef.current !== pinnedTenantId) return;
      // A response for the other tab (or an outdated request) must be
      // dropped: sign-in events rendering under the Admin Console tab is
      // exactly the kind of quiet misinformation an audit page can't have.
      if (tabRef.current !== pinnedTab) return;
      if (eventsSeqRef.current !== seq) return;

      if (result.success) {
        if (!append) {
          setListedFilters({
            ...filters,
            startTime:
              typeof result.data.startTime === "string"
                ? result.data.startTime
                : null,
            endTime:
              typeof result.data.endTime === "string" ? result.data.endTime : null,
          });
        }
        setEvents((prev) =>
          append ? [...prev, ...result.data.events] : result.data.events
        );
        setPageToken(result.data.nextPageToken);
        setSearched(true);
        if (!append) setExpanded(new Set());
      } else {
        setMessage({
          type: "error",
          text: result.error || "Could not load the activity.",
        });
      }
    } catch {
      if (eventsSeqRef.current !== seq) return;
      setMessage({ type: "error", text: "Could not reach the server." });
    } finally {
      // Only the latest request owns the spinner: a superseded response (tab
      // switched, newer load issued) must not re-enable the button while the
      // newer request is still in flight.
      if (eventsSeqRef.current === seq) setLoading(false);
    }
  };

  const generateDigest = async () => {
    setDigestLoading(true);
    setMessage(null);
    setDigest("");
    setDigestGaps(null);
    const pinnedTenantId = tenantId;
    try {
      const d = Number(digestDays);
      const res = await tfetch(
        "/api/ai/security-digest",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            days: Number.isInteger(d) && d >= 1 ? d : 7,
          }),
        },
        pinnedTenantId
      );
      const result = await res.json();
      if (tenantIdRef.current !== pinnedTenantId) return;

      if (result.success) {
        setDigest(result.data.summary);
        setDigestGaps(readCoverage(result.data));
        setDigestMeta(
          `Last ${result.data.days} day${result.data.days === 1 ? "" : "s"}`
        );
      } else {
        setMessage({
          type: "error",
          text: result.error || "The digest could not be written.",
        });
      }
    } catch {
      setMessage({ type: "error", text: "Could not reach the server." });
    } finally {
      setDigestLoading(false);
    }
  };

  const toggleExpanded = (index: number) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      return next;
    });
  };

  const eventBadgeVariant = (name: string) => {
    const n = name.toLowerCase();
    if (n.includes("fail") || n.includes("suspicious")) return "destructive";
    if (n.includes("challenge") || n.includes("verification")) return "warning";
    return "outline";
  };

  const loadOnEnter = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter" && !loading) void loadEvents(false);
  };

  return (
    <>
      <PageHeader
        title="Activity Reports"
        description="Sign-in and Admin console activity as Google reports it, which can be minutes to hours behind."
      />

      <PageBody>
        <FeedbackAlert message={message} />

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Sparkles />
              Security digest
            </CardTitle>
            <CardDescription>
              An AI summary of recent sign-ins and admin changes, with anything
              that looks suspicious.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="flex flex-wrap items-end gap-2">
              <div className="space-y-2">
                <Label htmlFor="digest-days">Days to cover</Label>
                <Input
                  id="digest-days"
                  type="number"
                  min={1}
                  max={30}
                  className="w-28"
                  value={digestDays}
                  onChange={(e) => setDigestDays(e.target.value)}
                />
              </div>
              <Button onClick={generateDigest} disabled={digestLoading}>
                <Sparkles />
                Generate digest
              </Button>
            </div>

            {digestLoading && (
              <p
                role="status"
                className="flex items-center gap-2 text-sm text-muted-foreground"
              >
                <Loader2 className="size-4 shrink-0 animate-spin" />
                Reading recent activity, then writing the digest…
              </p>
            )}

            {digest && (
              <>
                <Separator />
                <div className="max-w-3xl space-y-3">
                  <p className="flex items-center gap-2 text-sm font-medium">
                    <FileText className="size-4 shrink-0 text-primary" />
                    {digestMeta}
                  </p>
                  <CoverageNote gaps={digestGaps} />
                  {/* AiSummary carries the "advisory, verify it" callout itself. */}
                  <AiSummary text={digest} />
                </div>
              </>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Activity />
              Browse events
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <Tabs value={tab} onValueChange={switchTab}>
              <TabsList>
                <TabsTrigger value="login">Sign-ins</TabsTrigger>
                <TabsTrigger value="admin">Admin console</TabsTrigger>
              </TabsList>
              <TabsContent value={tab} className="mt-4 space-y-4">
                <div className="flex flex-wrap items-end gap-2">
                  <div className="space-y-2">
                    <Label htmlFor="user-filter">
                      {tab === "admin" ? "Admin" : "User"}{" "}
                      <span className="font-normal text-muted-foreground">
                        (optional)
                      </span>
                    </Label>
                    <Input
                      id="user-filter"
                      placeholder="user@yourdomain.com"
                      className="w-64"
                      value={userFilter}
                      onChange={(e) => setUserFilter(e.target.value)}
                      onKeyDown={loadOnEnter}
                    />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="days">Days to cover</Label>
                    <Input
                      id="days"
                      type="number"
                      min={1}
                      max={180}
                      className="w-28"
                      value={days}
                      onChange={(e) => setDays(e.target.value)}
                      onKeyDown={loadOnEnter}
                    />
                  </div>
                  <Button onClick={() => loadEvents(false)} disabled={loading}>
                    {loading ? <Loader2 className="animate-spin" /> : <Search />}
                    Load events
                  </Button>
                  <Button
                    variant="outline"
                    onClick={() =>
                      // While more pages exist the file holds only what has
                      // been loaded: say so in its name, so it is never taken
                      // for the whole window.
                      downloadCsv(
                        `activity-${tab}-${new Date().toISOString().slice(0, 10)}${pageToken ? "-PARTIAL" : ""}.csv`,
                        toCsv(events)
                      )
                    }
                    disabled={events.length === 0}
                  >
                    <Download />
                    {pageToken ? "Export CSV (loaded so far)" : "Export CSV"}
                  </Button>
                </div>

                {events.length === 0 ? (
                  <EmptyState>
                    {searched && !loading
                      ? "Google has reported no events in this window."
                      : "Load events to see activity."}
                  </EmptyState>
                ) : (
                  <div className="space-y-2">
                    <p className="text-xs text-muted-foreground">
                      {events.length.toLocaleString()} event
                      {events.length === 1 ? "" : "s"} loaded, newest first.
                      {pageToken
                        ? " More in this window are not loaded yet."
                        : ""}
                    </p>
                    {events.map((e, i) => {
                      const open = expanded.has(i);
                      const line = (
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <p className="text-sm font-medium">{e.actor}</p>
                            <Badge
                              variant={eventBadgeVariant(e.eventName)}
                              title={e.eventName || undefined}
                            >
                              {readable(e.eventName) || "Event"}
                            </Badge>
                            {e.eventType && (
                              <span
                                className="text-xs text-muted-foreground"
                                title={e.eventType}
                              >
                                {readable(e.eventType)}
                              </span>
                            )}
                          </div>
                          <p className="mt-0.5 text-xs text-muted-foreground">
                            {e.time ? new Date(e.time).toLocaleString() : "—"}
                            {e.ip && ` · ${e.ip}`}
                          </p>
                        </div>
                      );
                      return (
                        <div key={i} className="rounded-lg border bg-muted/30">
                          {e.params ? (
                            <button
                              type="button"
                              onClick={() => toggleExpanded(i)}
                              aria-expanded={open}
                              className="flex w-full items-center gap-3 rounded-lg p-3 text-left outline-none focus-visible:ring-3 focus-visible:ring-ring/40"
                            >
                              <ChevronRight
                                aria-hidden
                                className={cn(
                                  "size-4 shrink-0 text-muted-foreground transition-transform",
                                  open && "rotate-90"
                                )}
                              />
                              {line}
                            </button>
                          ) : (
                            // Nothing more to show for this event, so nothing
                            // to open: the gap keeps its text in line.
                            <div className="flex items-center gap-3 p-3">
                              <span aria-hidden className="size-4 shrink-0" />
                              {line}
                            </div>
                          )}
                          {open && e.params && (
                            <dl className="mx-3 mb-3 grid max-h-80 grid-cols-[auto_1fr] gap-x-4 gap-y-1 overflow-auto rounded-md bg-muted/50 p-3 text-xs">
                              {Object.entries(e.params).map(([name, value]) => (
                                <Fragment key={name}>
                                  <dt className="text-muted-foreground" title={name}>
                                    {readable(name)}
                                  </dt>
                                  <dd className="min-w-0 break-words font-mono">
                                    {value}
                                  </dd>
                                </Fragment>
                              ))}
                            </dl>
                          )}
                        </div>
                      );
                    })}
                    {pageToken && (
                      <div className="flex justify-center pt-2">
                        <Button
                          variant="outline"
                          onClick={() => loadEvents(true)}
                          disabled={loading}
                        >
                          {loading ? (
                            <Loader2 className="animate-spin" />
                          ) : (
                            <ArrowDown />
                          )}
                          Load more events
                        </Button>
                      </div>
                    )}
                  </div>
                )}
              </TabsContent>
            </Tabs>
          </CardContent>
        </Card>
      </PageBody>
    </>
  );
}
