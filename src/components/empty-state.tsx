import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/**
 * What a list shows when it has nothing in it. One line, said once: a card
 * that is empty does not also need a banner saying so.
 */
export function EmptyState({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <p className={cn("py-8 text-center text-sm text-muted-foreground", className)}>
      {children}
    </p>
  );
}
