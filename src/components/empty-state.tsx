import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/**
 * What a list shows when it has nothing in it. One line, said once: a card
 * that is empty does not also need a banner saying so.
 */
export function EmptyState({
  children,
  className,
  ...props
}: {
  children: ReactNode;
  className?: string;
} & Omit<React.ComponentProps<"p">, "children" | "className">) {
  return (
    <p
      className={cn("py-8 text-center text-sm text-muted-foreground", className)}
      {...props}
    >
      {children}
    </p>
  );
}
