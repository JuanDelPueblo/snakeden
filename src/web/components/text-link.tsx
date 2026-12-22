import { cn } from "cn";
import type { ReactNode } from "react";
import { Link } from "wouter";

/** A link among other text. The line below it is always there, because a finger can't hover. */
export function TextLink({
  href,
  className,
  children,
}: {
  href: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <Link
      href={href}
      className={cn(
        "underline decoration-foreground/35 underline-offset-3 hover:decoration-current pointer-coarse:relative pointer-coarse:after:absolute pointer-coarse:after:-inset-x-2 pointer-coarse:after:-inset-y-3.5",
        className,
      )}
    >
      {children}
    </Link>
  );
}
