import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

interface PageHeaderProps {
  /** The same words as the page's sidebar entry. */
  title: string;
  /** One sentence. Leave it out when the title says enough. */
  description?: ReactNode;
  /** Controls aligned to the right of the title (status pills, primary actions). */
  actions?: ReactNode;
}

export function PageHeader({ title, description, actions }: PageHeaderProps) {
  return (
    <header className="mb-6 flex flex-wrap items-end justify-between gap-x-6 gap-y-4">
      <div className="min-w-0 max-w-3xl">
        <h1 className="text-2xl font-semibold tracking-tight text-balance">
          {title}
        </h1>
        {description && (
          <p className="mt-1.5 text-sm leading-relaxed text-muted-foreground text-pretty">
            {description}
          </p>
        )}
      </div>
      {actions && (
        <div className="flex max-w-full shrink-0 flex-wrap items-center gap-2">{actions}</div>
      )}
    </header>
  );
}

/**
 * Everything under the header. There are two widths and no others: "narrow"
 * for a page that is one form or a column of settings, "wide" for lists and
 * side-by-side cards. Banners go inside it, so they are as wide as the content
 * they are about.
 */
export function PageBody({
  width = "wide",
  className,
  children,
}: {
  width?: "narrow" | "wide";
  className?: string;
  children: ReactNode;
}) {
  return (
    <div className={cn("space-y-6", width === "narrow" && "max-w-3xl", className)}>
      {children}
    </div>
  );
}
