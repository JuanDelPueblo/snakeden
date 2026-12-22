import { cn } from "cn";
import { ChevronDownIcon } from "lucide-react";
import { Button } from "@/web/components/ui/button.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/web/components/ui/dropdown-menu.tsx";

/** Narrows a list to one of several things, such as the apps of one machine. */
export function Choice({
  label,
  all,
  options,
  value,
  onChange,
  align,
  className,
}: {
  /** What is chosen, for screen readers, for example "Machine". */
  label: string;
  /** What it says while nothing is chosen, for example "All machines". */
  all: string;
  options: { id: string; name: string }[];
  /** An id, or "" for all. */
  value: string;
  onChange: (value: string) => void;
  align?: "start" | "end";
  className?: string;
}) {
  const current =
    options.find(({ id }) => id === value)?.name ?? (value || all);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            variant="outline"
            aria-label={`${label}: ${current}`}
            className={cn("min-w-0", className)}
          />
        }
      >
        <span className="max-w-36 truncate sm:max-w-56">{current}</span>
        <ChevronDownIcon className="text-muted-foreground" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align={align} className="w-auto max-w-72 min-w-44">
        <DropdownMenuRadioGroup value={value} onValueChange={onChange}>
          {[{ id: "", name: all }, ...options].map(({ id, name }) => (
            <DropdownMenuRadioItem closeOnClick key={id} value={id}>
              {name}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
