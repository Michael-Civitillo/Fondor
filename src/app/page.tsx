"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { PageHeader } from "@/components/page-header";
import { AICommandPanel } from "@/components/ai-command-panel";
import { cn } from "@/lib/utils";
import { useTenantList } from "@/lib/tenant-client";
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
} from "lucide-react";

interface GwsStatus {
  installed: boolean;
  version?: string;
  authenticated: boolean;
  /** True in the packaged desktop build, where the gws CLI is optional. */
  packaged?: boolean;
}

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

/** Where the gws CLI stands, in a build that uses it. Links to Setup. */
function CliStatusPill({ status }: { status: GwsStatus }) {
  const ok = status.installed && status.authenticated;
  const label = status.installed
    ? `gws ${status.version ?? ""}`.trim() +
      (status.authenticated ? " · signed in" : " · not signed in")
    : "gws not installed";

  return (
    <Link
      href="/setup"
      className="group inline-flex h-8 items-center gap-2 rounded-full border border-border bg-card pr-2.5 pl-3 text-xs font-medium text-foreground/80 shadow-xs outline-none transition-colors hover:border-foreground/20 hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/40"
    >
      <span
        aria-hidden
        className={cn("size-2 rounded-full", ok ? "bg-success" : "bg-danger")}
      />
      <span className="font-mono text-[11px]">{label}</span>
      <ChevronRight className="size-3.5 text-muted-foreground transition-transform group-hover:translate-x-0.5" />
    </Link>
  );
}

export default function Dashboard() {
  const [status, setStatus] = useState<GwsStatus | null>(null);
  const [loading, setLoading] = useState(true);
  // The page-wide tenant list (the sidebar's), not a request of our own.
  // Until it has loaded the count is unknown, which must NOT trigger the
  // first-run banner — telling an established operator to start onboarding
  // because one fetch failed is worse than showing no banner.
  const tenantList = useTenantList();
  const tenantCount = tenantList.status === "loaded" ? tenantList.tenants.length : null;

  useEffect(() => {
    fetch("/api/gws/status")
      .then((res) => res.json())
      .catch(() => ({ installed: false, authenticated: false } as GwsStatus))
      .then((s) => setStatus(s))
      .finally(() => setLoading(false));
  }, []);

  const showFirstRunBanner = !loading && tenantCount === 0;
  // The packaged desktop build talks to Google through the googleapis SDK and
  // never needs the gws CLI, so report its absence as a neutral fact.
  const cliOptional = !!status?.packaged;

  return (
    <>
      <PageHeader
        title="Dashboard"
        // In the desktop build the CLI is optional, so its state is not news.
        actions={
          status && !cliOptional ? <CliStatusPill status={status} /> : undefined
        }
      />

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
              No tenants yet
            </span>
            <span className="mt-0.5 block text-[13px] leading-relaxed text-muted-foreground">
              The setup guide takes about ten minutes: a service account, then
              your first Google Workspace tenant.
            </span>
          </span>
          <span className="inline-flex shrink-0 items-center gap-1 text-sm font-medium text-primary">
            Start
            <ArrowRight className="size-4 transition-transform group-hover:translate-x-0.5" />
          </span>
        </Link>
      )}

      {/* AI Command */}
      <section className="mb-8">
        <AICommandPanel />
      </section>

      {/* Every page, as a map: the same groups as the sidebar. */}
      <div className="space-y-6">
        {taskGroups.map((group) => (
          <section key={group.label} aria-label={group.label}>
            <h2 className="mb-2 text-[11px] font-semibold uppercase tracking-[0.12em] text-muted-foreground">
              {group.label}
            </h2>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
              {group.tasks.map((task) => (
                <Link
                  key={task.href}
                  href={task.href}
                  className="group flex items-center gap-3 rounded-lg border border-border bg-card p-2.5 outline-none transition-colors hover:border-foreground/20 hover:bg-muted/40 focus-visible:ring-3 focus-visible:ring-ring/40"
                >
                  <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-muted text-foreground/70 transition-colors group-hover:bg-primary/10 group-hover:text-primary">
                    <task.icon className="size-4" />
                  </span>
                  <span className="min-w-0">
                    <span className="block truncate text-[13px] font-semibold tracking-tight">
                      {task.title}
                    </span>
                    <span
                      className="block truncate text-xs text-muted-foreground"
                      title={task.description}
                    >
                      {task.description}
                    </span>
                  </span>
                </Link>
              ))}
            </div>
          </section>
        ))}
      </div>
    </>
  );
}
