import { cn } from "cn";
import { LoaderCircleIcon } from "lucide-react";

export function Spinner({ className }: { className?: string }) {
  return (
    <LoaderCircleIcon
      aria-hidden
      className={cn("size-4 shrink-0 animate-spin", className)}
    />
  );
}
