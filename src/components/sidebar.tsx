"use client";

import { useEffect, useRef, useState, type CSSProperties } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import Image from "next/image";
import {
  LayoutDashboard,
  Mail,
  CalendarDays,
  ArrowRightLeft,
  Globe,
  Shield,
  Settings,
  Building2,
  UserMinus,
  Share2,
  FolderTree,
  Download,
  Upload,
  ScrollText,
  Users,
  Activity,
  Layers,
  KeyRound,
  Settings2,
  ShieldCheck,
  UserSearch,
  UserPlus,
  Ticket,
  Signature,
  Menu,
  X,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { TenantSwitcher } from "./tenant-switcher";
import { useSwitchFailure } from "@/lib/tenant-client";
import { SidebarFooter } from "./sidebar-footer";

interface NavItem {
  name: string;
  href: string;
  icon: React.ComponentType<{ className?: string; strokeWidth?: number }>;
}

interface NavGroup {
  label: string | null;
  items: NavItem[];
}

const navigation: NavGroup[] = [
  {
    label: null,
    items: [
      { name: "Dashboard", href: "/", icon: LayoutDashboard },
    ],
  },
  {
    label: "Access",
    items: [
      { name: "Email Delegation", href: "/email-delegation", icon: Mail },
      { name: "Delegate Lookup", href: "/delegation-lookup", icon: UserSearch },
      {
        name: "Calendar Delegation",
        href: "/calendar-delegation",
        icon: CalendarDays,
      },
      { name: "Groups", href: "/groups", icon: Users },
      { name: "Email Signatures", href: "/signatures", icon: Signature },
    ],
  },
  {
    label: "Transfers",
    items: [
      { name: "Email Transfer", href: "/email-transfer", icon: ArrowRightLeft },
      {
        name: "Calendar Transfer",
        href: "/calendar-transfer",
        icon: ArrowRightLeft,
      },
      { name: "Drive Transfer", href: "/drive-transfer", icon: FolderTree },
    ],
  },
  {
    label: "Lifecycle",
    items: [
      { name: "New User", href: "/new-user", icon: UserPlus },
      { name: "Licences", href: "/licenses", icon: Ticket },
      { name: "Domain Change", href: "/domain-change", icon: Globe },
      { name: "Offboarding", href: "/offboarding", icon: UserMinus },
      { name: "Bulk Operations", href: "/bulk", icon: Layers },
    ],
  },
  {
    label: "Backup",
    items: [
      { name: "Mailbox Export", href: "/mailbox-export", icon: Download },
      { name: "Mailbox Import", href: "/mailbox-import", icon: Upload },
    ],
  },
  {
    label: "Audits",
    items: [
      { name: "Security Check", href: "/security-check", icon: ShieldCheck },
      { name: "Sharing Audit", href: "/sharing-audit", icon: Share2 },
      { name: "User Audit", href: "/audit", icon: Shield },
      { name: "Activity Reports", href: "/activity-reports", icon: Activity },
      { name: "Audit Log", href: "/audit-log", icon: ScrollText },
    ],
  },
  {
    label: "Settings",
    items: [
      { name: "Setup", href: "/setup", icon: Settings },
      { name: "Tenants", href: "/tenants", icon: Building2 },
      { name: "Single Sign-On", href: "/sso", icon: KeyRound },
      { name: "App Settings", href: "/settings", icon: Settings2 },
    ],
  },
];

const logoGlow = {
  "--rgb-glow-spread": "2px",
  "--rgb-glow-blur": "9px",
  "--rgb-speed": "10s",
} as CSSProperties;

function Brand() {
  return (
    <>
      <span className="rgb-glow shrink-0 rounded-[10px]" style={logoGlow}>
        <span className="rgb-glow-aura" aria-hidden="true" />
        <Image
          src="/logo.svg"
          alt=""
          width={32}
          height={32}
          className="relative block rounded-[10px]"
          priority
        />
      </span>
      <span className="min-w-0 leading-tight">
        <span className="block truncate text-[13px] font-semibold tracking-tight">
          Fondor Open Admin
        </span>
        <span className="block truncate text-[11px] text-muted-foreground">
          for Google Workspace
        </span>
      </span>
    </>
  );
}

/**
 * The navigation. From the `lg` breakpoint up it is a fixed column; below
 * that it is a drawer, opened from a bar across the top of the page, so a
 * narrow window gets its whole width for content.
 */
export function Sidebar() {
  const pathname = usePathname();
  const navRef = useRef<HTMLElement>(null);
  // Only matters below `lg`: the column is always shown above it. The drawer
  // remembers which page it was opened on, so going anywhere else closes it.
  const [openOn, setOpenOn] = useState<string | null>(null);
  const drawerOpen = openOn === pathname;
  // Once left, a page doesn't have it open again when Back returns to it.
  if (openOn !== null && !drawerOpen) setOpenOn(null);
  const setDrawerOpen = (open: boolean) => setOpenOn(open ? pathname : null);
  // A switch of tenant that did not go through: said in the top bar as well.
  const switchFailed = useSwitchFailure();

  useEffect(() => {
    if (!drawerOpen) return;
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") setOpenOn(null);
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [drawerOpen]);

  // The list is longer than most windows are tall, so the page being shown
  // can be below the fold. Bring its entry into view, with a little room
  // around it, without moving the list when it is already visible.
  useEffect(() => {
    const nav = navRef.current;
    const current = nav?.querySelector<HTMLElement>('[aria-current="page"]');
    if (!nav || !current) return;
    const frame = nav.getBoundingClientRect();
    const item = current.getBoundingClientRect();
    const margin = 40;
    if (item.top < frame.top + margin) {
      nav.scrollTop += item.top - frame.top - margin;
    } else if (item.bottom > frame.bottom - margin) {
      nav.scrollTop += item.bottom - frame.bottom + margin;
    }
  }, [pathname]);

  if (pathname === "/login") return null;

  return (
    <>
      {/* Top bar: narrow windows only. */}
      <div className="fixed inset-x-0 top-0 z-40 flex h-14 items-center gap-2 border-b border-sidebar-border bg-sidebar px-3 text-sidebar-foreground lg:hidden">
        <Button
          variant="ghost"
          size="icon"
          aria-label="Open menu"
          aria-expanded={drawerOpen}
          aria-controls="primary-sidebar"
          onClick={() => setDrawerOpen(true)}
        >
          <Menu />
        </Button>
        <Link
          href="/"
          className="flex min-w-0 items-center gap-3 rounded-lg outline-none focus-visible:ring-3 focus-visible:ring-ring/40"
        >
          <Brand />
        </Link>
        {/* What the sidebar says under its tenant control, which is out of
            view here until the menu is opened: without it, a switch that did
            not go through was said nowhere on a narrow screen. */}
        {switchFailed && !drawerOpen && (
          <p
            role="alert"
            data-testid="switch-failed-bar"
            className="ml-auto max-w-[45%] shrink-0 text-right text-[11px] leading-snug text-danger"
          >
            {switchFailed.answered
              ? "Switch failed: still on the previous tenant"
              : "No answer: still on the previous tenant"}
          </p>
        )}
      </div>

      {drawerOpen && (
        <div
          aria-hidden
          className="fixed inset-0 z-40 bg-black/30 lg:hidden dark:bg-black/50"
          onClick={() => setDrawerOpen(false)}
        />
      )}

      <aside
        id="primary-sidebar"
        className={cn(
          "fixed inset-y-0 left-0 z-50 flex w-64 flex-col border-r border-sidebar-border bg-sidebar text-sidebar-foreground transition-[translate,visibility] duration-200 lg:visible lg:translate-x-0",
          // Hidden, not just moved off screen, so its links leave the tab order.
          drawerOpen ? "visible translate-x-0 shadow-xl" : "invisible -translate-x-full"
        )}
      >
        <div className="flex items-center gap-1 pr-2">
          <Link
            href="/"
            className="flex min-w-0 flex-1 items-center gap-3 px-5 pt-5 pb-4 outline-none focus-visible:ring-3 focus-visible:ring-ring/40"
          >
            <Brand />
          </Link>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="Close menu"
            className="lg:hidden"
            onClick={() => setDrawerOpen(false)}
          >
            <X />
          </Button>
        </div>

        <div className="px-3 pb-1">
          <TenantSwitcher />
        </div>

        <nav
          ref={navRef}
          aria-label="Primary"
          className="scroll-fade-y scrollbar-thin min-h-0 flex-1 overflow-y-auto px-3 pt-3 pb-6"
        >
          {navigation.map((group) => (
            <div key={group.label ?? "main"} className="mb-4 last:mb-0">
              {group.label && (
                <p className="px-3 pb-1.5 text-[11px] font-semibold uppercase tracking-[0.12em] text-muted-foreground/70">
                  {group.label}
                </p>
              )}
              <ul className="space-y-px">
                {group.items.map((item) => {
                  const isActive =
                    pathname === item.href ||
                    (item.href !== "/" && pathname.startsWith(item.href + "/"));
                  return (
                    <li key={item.href}>
                      <Link
                        href={item.href}
                        aria-current={isActive ? "page" : undefined}
                        className={cn(
                          "group/nav relative flex items-center gap-2.5 rounded-lg px-3 py-[7px] text-[13px] font-medium outline-none transition-colors focus-visible:ring-3 focus-visible:ring-ring/40",
                          isActive
                            ? "bg-sidebar-accent text-sidebar-accent-foreground"
                            : "text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground"
                        )}
                      >
                        {isActive && (
                          <span
                            aria-hidden
                            className="absolute top-1/2 -left-3 h-5 w-[3px] -translate-y-1/2 rounded-r-full bg-primary"
                          />
                        )}
                        <item.icon
                          className={cn(
                            "size-4 shrink-0 transition-colors",
                            isActive
                              ? "text-primary"
                              : "text-muted-foreground/80 group-hover/nav:text-foreground"
                          )}
                          strokeWidth={isActive ? 2.25 : 2}
                        />
                        <span className="truncate">{item.name}</span>
                      </Link>
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
        </nav>

        <SidebarFooter />
      </aside>
    </>
  );
}
