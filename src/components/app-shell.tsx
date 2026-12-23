"use client";

import { usePathname } from "next/navigation";
import { ThemeToggle } from "./theme-toggle";
import { ConnectionNotice } from "./connection-notice";

/**
 * Wraps page content with the sidebar offset and page gutter. The login page
 * has no sidebar, so it gets a floating theme toggle instead of the one in
 * the sidebar footer.
 *
 * Below the `lg` breakpoint the sidebar is a drawer (see sidebar.tsx), so the
 * content takes the full width and leaves room for the bar that opens it.
 */
export function AppShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  if (pathname === "/login") {
    return (
      <main className="min-h-screen flex-1">
        <div className="fixed top-4 right-4 z-40">
          <ThemeToggle variant="floating" />
        </div>
        {children}
      </main>
    );
  }
  return (
    <main className="min-h-screen min-w-0 flex-1 bg-background pt-14 lg:ml-64 lg:pt-0">
      <div className="px-4 py-6 sm:px-8 sm:py-8 lg:px-10 lg:py-9">
        <div className="mx-auto w-full max-w-6xl">
          <ConnectionNotice />
          {children}
        </div>
      </div>
    </main>
  );
}
