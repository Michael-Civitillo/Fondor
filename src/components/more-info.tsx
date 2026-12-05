import type { ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { cn } from "@/lib/utils";

/**
 * Background that is worth having but not worth reading on every visit: how
 * something works, why a number may look odd. Closed by default.
 *
 * Not for warnings. Anything that guards an action that cannot be undone, or
 * changes how a result should be read, stays on the page in plain sight.
 */
export function MoreInfo({
  label = "More about this",
  className,
  children,
}: {
  label?: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  return (
    <details className={cn("group/more text-xs text-muted-foreground", className)}>
      <summary className="inline-flex cursor-pointer list-none items-center gap-1 rounded-sm font-medium text-foreground/70 outline-none transition-colors hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/40 [&::-webkit-details-marker]:hidden">
        <ChevronRight
          aria-hidden
          className="size-3.5 transition-transform group-open/more:rotate-90"
        />
        {label}
      </summary>
      <div className="mt-2 space-y-2 leading-relaxed">{children}</div>
    </details>
  );
}
