"use client";

import { useEffect, useRef, useSyncExternalStore } from "react";
import Link from "next/link";
import { PageHeader } from "@/components/page-header";
import { AICommandPanel } from "@/components/ai-command-panel";
import { cn } from "@/lib/utils";
import { useCurrentTenant, useTenantList } from "@/lib/tenant-client";
import {
  checkedAgo,
  loadConnection,
  runConnectionCheck,
  useConnection,
  type ConnectionSnapshot,
} from "@/lib/connection-client";
import { connectionIsHealthy, describeDiagnosis } from "@/lib/connection-diagnosis";
import {
  checkFacts,
  PAGES_NEEDING_AI,
  pageVerdict,
  unmetLabels,
} from "@/lib/page-permissions";
import {
  Mail,
  CalendarDays,
  ArrowRightLeft,
  Globe,
  Shield,
  UserMinus,
  Share2,
  Sparkles,
  ArrowRight,
  ChevronRight,
  FolderTree,
  Download,
  Upload,
  Users,
  Layers,
  Activity,
  ScrollText,
  ShieldCheck,
  UserSearch,
  UserPlus,
  Ticket,
  Signature,
  Loader2,
  Lock,
  X,
} from "lucide-react";

interface Task {
  title: string;
  description: string;
  href: string;
  icon: React.ComponentType<{ className?: string }>;
}

interface TaskGroup {
  label: string;
  tasks: Task[];
}

const taskGroups: TaskGroup[] = [
  {
    label: "Access",
    tasks: [
      {
        title: "Email Delegation",
        description: "Share a mailbox, no passwords",
        href: "/email-delegation",
        icon: Mail,
      },
      {
        title: "Delegate Lookup",
        description: "Mailboxes a person can open",
        href: "/delegation-lookup",
        icon: UserSearch,
      },
      {
        title: "Calendar Delegation",
        description: "Share a calendar",
        href: "/calendar-delegation",
        icon: CalendarDays,
      },
      {
        title: "Groups",
        description: "Members and memberships",
        href: "/groups",
        icon: Users,
      },
      {
        title: "Email Signatures",
        description: "One template for everyone",
        href: "/signatures",
        icon: Signature,
      },
    ],
  },
  {
    label: "Transfers",
    tasks: [
      {
        title: "Email Transfer",
        description: "Forward mail to someone else",
        href: "/email-transfer",
        icon: ArrowRightLeft,
      },
      {
        title: "Calendar Transfer",
        description: "Hand over a calendar",
        href: "/calendar-transfer",
        icon: ArrowRightLeft,
      },
      {
        title: "Drive Transfer",
        description: "Hand over Drive folders",
        href: "/drive-transfer",
        icon: FolderTree,
      },
    ],
  },
  {
    label: "Lifecycle",
    tasks: [
      {
        title: "New User",
        description: "Create accounts, reset passwords",
        href: "/new-user",
        icon: UserPlus,
      },
      {
        title: "Licences",
        description: "Who holds what, and what is idle",
        href: "/licenses",
        icon: Ticket,
      },
      {
        title: "Domain Change",
        description: "Move a user to another domain",
        href: "/domain-change",
        icon: Globe,
      },
      {
        title: "Offboarding",
        description: "All the steps for a leaver",
        href: "/offboarding",
        icon: UserMinus,
      },
      {
        title: "Bulk Operations",
        description: "One operation, many users",
        href: "/bulk",
        icon: Layers,
      },
    ],
  },
  {
    label: "Backup and audits",
    tasks: [
      {
        title: "Mailbox Export",
        description: "Back up a whole mailbox",
        href: "/mailbox-export",
        icon: Download,
      },
      {
        title: "Mailbox Import",
        description: "Restore a mailbox backup",
        href: "/mailbox-import",
        icon: Upload,
      },
      {
        title: "Security Check",
        description: "Six common risks, one scan",
        href: "/security-check",
        icon: ShieldCheck,
      },
      {
        title: "Sharing Audit",
        description: "Drive files shared outside",
        href: "/sharing-audit",
        icon: Share2,
      },
      {
        title: "User Audit",
        description: "One user's access, summarised",
        href: "/audit",
        icon: Shield,
      },
      {
        title: "Activity Reports",
        description: "Sign-ins and admin activity",
        href: "/activity-reports",
        icon: Activity,
      },
      {
        title: "Audit Log",
        description: "Every change made here",
        href: "/audit-log",
        icon: ScrollText,
      },
    ],
  },
];

/**
 * Where the connection to Google stands for the tenant the page is on, from
 * the last check that ran. Links to the Tenants page, where it can be fixed
 * or checked again.
 */
function ConnectionPill({ connection }: { connection: ConnectionSnapshot }) {
  if (connection.status !== "loaded") return null;
  if (connection.source === "none") return null;

  let tone: "ok" | "warn" | "bad" | "idle" = "idle";
  let label: string;
  let title: string | undefined;
  const health = connection.health;
  if (connection.source === "environment") {
    label = "Using the server's own credentials";
    title = "No tenant is configured: Open Admin runs on the key and admin address in the server's environment.";
  } else if (connection.checking && !health) {
    label = "Checking the connection…";
  } else if (!health) {
    label = "Connection not checked yet";
  } else {
    const unclear = health.unclear.length;
    const total = health.granted.length + health.missing.length + unclear;
    title = `Checked ${checkedAgo(health.checkedAt)}`;
    if (!checkFacts(health)) {
      // The connection as a whole failed: the reason, not a count.
      tone = "bad";
      label = describeDiagnosis(health.diagnosis, {
        total,
        missing: health.missing.length,
        unclear,
        adminEmail: health.adminEmail,
      }).title;
    } else if (health.adminRole === "none") {
      tone = "bad";
      label = `Google does not accept ${health.adminEmail} as an administrator`;
    } else {
      tone = connectionIsHealthy(health) ? "ok" : "warn";
      label =
        `Connected as ${health.adminEmail} · ${health.granted.length} of ${total} permissions` +
        (health.permissionSet === "audit" ? " (audits only)" : "") +
        (unclear > 0 ? ` · no clear answer for ${unclear}` : "") +
        (health.apis.some((a) => a.state === "disabled") ? " · an API is switched off" : "");
    }
  }

  return (
    <Link
      href="/tenants"
      title={title}
      data-testid="connection-pill"
      data-tone={tone}
      className="group inline-flex min-h-8 max-w-full items-center gap-2 rounded-full border border-border bg-card py-1 pr-2.5 pl-3 text-xs font-medium text-foreground/80 shadow-xs outline-none transition-colors hover:border-foreground/20 hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/40"
    >
      {connection.checking ? (
        <Loader2 aria-hidden className="size-3 shrink-0 animate-spin text-muted-foreground" />
      ) : (
        <span
          aria-hidden
          className={cn(
            "size-2 shrink-0 rounded-full",
            tone === "ok"
              ? "bg-success"
              : tone === "warn"
                ? "bg-warning"
                : tone === "bad"
                  ? "bg-danger"
                  : "bg-muted-foreground/50"
          )}
        />
      )}
      <span className="min-w-0 truncate">{label}</span>
      <ChevronRight className="size-3.5 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5" />
    </Link>
  );
}

const FIRST_ACTION_DISMISSED = "open-admin.first-action-dismissed";
const dismissalListeners = new Set<() => void>();

function readDismissed(): boolean {
  try {
    return localStorage.getItem(FIRST_ACTION_DISMISSED) === "1";
  } catch {
    return false;
  }
}

/**
 * Whether this browser has dismissed the "start here" suggestion. Read from
 * storage as an external store, so the server render and the first paint
 * agree (dismissed) and it never flashes for someone who has closed it.
 */
function useFirstActionDismissed(): [boolean, () => void] {
  const dismissed = useSyncExternalStore(
    (fn) => {
      dismissalListeners.add(fn);
      return () => {
        dismissalListeners.delete(fn);
      };
    },
    readDismissed,
    () => true
  );
  const dismiss = () => {
    try {
      localStorage.setItem(FIRST_ACTION_DISMISSED, "1");
    } catch {
      // Private mode: nothing to remember it in.
    }
    for (const fn of dismissalListeners) fn();
  };
  return [dismissed, dismiss];
}

export default function Dashboard() {
  // The page-wide tenant list (the sidebar's), not a request of our own.
  // Until it has loaded the count is unknown, which must NOT trigger the
  // first-run banner — telling an established operator to start onboarding
  // because one fetch failed is worse than showing no banner.
  const tenantList = useTenantList();
  const tenantCount = tenantList.status === "loaded" ? tenantList.tenants.length : null;
  const { id: tenantId } = useCurrentTenant();
  const connection = useConnection();
  const [firstActionDismissed, dismissFirstAction] = useFirstActionDismissed();

  // The stored status is shared by every page and kept while the app is
  // open. Coming back to the dashboard is when it is read again: a Security
  // Check may have finished since, which retires the suggestion below.
  const knownOnArrival = useRef(connection.status === "loaded");
  useEffect(() => {
    if (!knownOnArrival.current) return;
    knownOnArrival.current = false;
    void loadConnection(tenantId, { force: true });
  }, [tenantId]);

  // Opening the dashboard is when a tenant's status is refreshed: a check
  // runs if none ever has, or the last one is stale (a day old when all was
  // well, minutes when nothing worked). Once per tenant per visit, and never
  // while another is running.
  const checkedFor = useRef<string | null>(null);
  useEffect(() => {
    if (connection.status !== "loaded" || connection.source !== "tenant") return;
    const id = connection.tenantId;
    if (!id || id !== tenantId || connection.checking || checkedFor.current === id) return;
    if (connection.health && !connection.stale) return;
    checkedFor.current = id;
    void runConnectionCheck(id);
  }, [connection, tenantId]);

  const known = connection.status === "loaded";
  // Only once the server has said there is nothing to connect with. An empty
  // tenant list alone does not mean that: an install can run on credentials
  // in its environment, and was told to set itself up on every visit while
  // the answer was still on its way.
  const showFirstRunBanner = known && connection.source === "none" && tenantCount === 0;
  const showFirstAction =
    known &&
    connection.source === "tenant" &&
    !connection.firstScanDone &&
    !firstActionDismissed;
  // The AI box needs a Gemini key. Without one it can only answer with an
  // error, so it gives way to one line saying how to turn it on. If the
  // status could not be read, show the box as before.
  const aiOff = known && !connection.ai;

  /**
   * Why a page is out of reach for this tenant, or null. Only what is known:
   * the tenant's permission set, and what its last connection check found
   * refused. Permissions only: a fault of the connection as a whole, an API
   * that is off or an address that is not an administrator is one thing to
   * fix, said once in the status at the top. A card stays a link either way;
   * the page itself explains.
   */
  function outOfReach(
    href: string
  ): { needs: "ai" | "permission"; label: string; why: string } | null {
    if (!known || connection.source === "none") return null;
    if (PAGES_NEEDING_AI.has(href) && !connection.ai) {
      return {
        needs: "ai",
        label: "Needs a Gemini API key",
        why: "It has the AI write its report, and no key is set.",
      };
    }
    if (connection.source !== "tenant") return null;
    const verdict = pageVerdict(
      href,
      connection.permissionSet,
      checkFacts(connection.health)
    );
    const unmet = (verdict?.page ?? []).filter(
      (need) => need.why === "set" || need.why === "missing"
    );
    if (unmet.length === 0) return null;
    const names = unmetLabels(unmet).join(", ");
    return {
      needs: "permission",
      label: "Needs more permissions",
      why: unmet.some((need) => need.why === "set")
        ? `Not part of the audits-only permissions (needs ${names})`
        : `Google has not authorised: ${names}`,
    };
  }

  return (
    <>
      <PageHeader title="Dashboard" actions={<ConnectionPill connection={connection} />} />

      {/* First-run banner */}
      {showFirstRunBanner && (
        <Link
          href="/setup"
          className="group mb-6 flex items-center gap-4 rounded-xl border border-primary/25 bg-primary/5 p-4 outline-none transition-colors hover:bg-primary/8 focus-visible:ring-3 focus-visible:ring-ring/40"
        >
          <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
            <Sparkles className="size-4" />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block text-sm font-semibold tracking-tight">
              Not connected to Google Workspace yet
            </span>
            <span className="mt-0.5 block text-[13px] leading-relaxed text-muted-foreground">
              The setup guide takes about ten minutes: a service account key,
              two approvals in Google, and your admin address.
            </span>
          </span>
          <span className="inline-flex shrink-0 items-center gap-1 text-sm font-medium text-primary">
            Start
            <ArrowRight className="size-4 transition-transform group-hover:translate-x-0.5" />
          </span>
        </Link>
      )}

      {/* A first thing to do, until a Security Check has run once. */}
      {showFirstAction && (
        <div
          data-testid="first-action"
          className="mb-6 flex items-center gap-4 rounded-xl border border-primary/25 bg-primary/5 p-4"
        >
          <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
            <ShieldCheck className="size-4" />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block text-sm font-semibold tracking-tight">
              A good place to start: run a Security Check
            </span>
            <span className="mt-0.5 block text-[13px] leading-relaxed text-muted-foreground">
              One scan for six common risks, from accounts without 2-Step
              Verification to mail forwarded outside. It only reads.
            </span>
          </span>
          <Link
            href="/security-check"
            className="inline-flex shrink-0 items-center gap-1 rounded-sm text-sm font-medium text-primary outline-none focus-visible:ring-3 focus-visible:ring-ring/40"
          >
            Open
            <ArrowRight className="size-4" />
          </Link>
          <button
            type="button"
            onClick={dismissFirstAction}
            aria-label="Dismiss this suggestion"
            className="shrink-0 rounded-md p-1 text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/40"
          >
            <X className="size-4" />
          </button>
        </div>
      )}

      {/* AI Command, when there is a key for it. */}
      {aiOff ? (
        <p
          data-testid="ai-off"
          className="mb-8 flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-dashed px-3.5 py-2.5 text-[13px] text-muted-foreground"
        >
          <Sparkles className="size-3.5 shrink-0" aria-hidden />
          <span>
            AI Command (type a request in plain English) is off: it needs a
            Gemini API key.
          </span>
          {connection.source === "environment" ? (
            // No tenant to add one to.
            <span>Set GOOGLE_GENERATIVE_AI_API_KEY on the server and restart it.</span>
          ) : (
            <Link
              href="/tenants"
              className="rounded-sm font-medium text-foreground underline underline-offset-2 outline-none focus-visible:ring-3 focus-visible:ring-ring/40"
            >
              Add one on the Tenants page
            </Link>
          )}
        </p>
      ) : (
        <section className="mb-8">
          <AICommandPanel />
        </section>
      )}

      {/* Every page, as a map: the same groups as the sidebar. */}
      <div className="space-y-6">
        {taskGroups.map((group) => (
          <section key={group.label} aria-label={group.label}>
            <h2 className="mb-2 text-[11px] font-semibold uppercase tracking-[0.12em] text-muted-foreground">
              {group.label}
            </h2>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
              {group.tasks.map((task) => {
                const blocked = outOfReach(task.href);
                return (
                  <Link
                    key={task.href}
                    href={task.href}
                    title={blocked?.why}
                    data-out-of-reach={blocked?.needs}
                    className={cn(
                      "group flex items-center gap-3 rounded-lg border border-border bg-card p-2.5 outline-none transition-colors hover:border-foreground/20 hover:bg-muted/40 focus-visible:ring-3 focus-visible:ring-ring/40",
                      blocked && "border-dashed bg-transparent"
                    )}
                  >
                    <span
                      className={cn(
                        "flex size-8 shrink-0 items-center justify-center rounded-md bg-muted text-foreground/70 transition-colors group-hover:bg-primary/10 group-hover:text-primary",
                        blocked && "text-muted-foreground"
                      )}
                    >
                      <task.icon className="size-4" />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span
                        className={cn(
                          "block truncate text-[13px] font-semibold tracking-tight",
                          blocked && "text-muted-foreground"
                        )}
                      >
                        {task.title}
                      </span>
                      <span
                        className="block truncate text-xs text-muted-foreground"
                        title={blocked ? undefined : task.description}
                      >
                        {blocked ? blocked.label : task.description}
                      </span>
                    </span>
                    {blocked && (
                      <Lock aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                    )}
                  </Link>
                );
              })}
            </div>
          </section>
        ))}
      </div>
    </>
  );
}
