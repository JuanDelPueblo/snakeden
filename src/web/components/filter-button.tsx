import { cn } from "cn";
import { CheckIcon } from "lucide-react";
import type { ReactNode } from "react";
import { Button } from "@/web/components/ui/button.tsx";

/** Shows only a part of a list while it is pressed. */
export function FilterButton({
  pressed,
  onChange,
  count,
  className,
  children,
}: {
  pressed: boolean;
  onChange: (pressed: boolean) => void;
  /** How many entries it would leave. */
  count?: number;
  className?: string;
  children: ReactNode;
}) {
  return (
    <Button
      variant="outline"
      aria-pressed={pressed}
      onClick={() => onChange(!pressed)}
      className={cn(
        "aria-pressed:border-primary aria-pressed:bg-accent aria-pressed:text-accent-foreground",
        className,
      )}
    >
      {pressed && <CheckIcon />}
      {children}
      {count !== undefined && (
        <span className="text-muted-foreground in-aria-pressed:text-inherit">
          {count}
        </span>
      )}
    </Button>
  );
}
