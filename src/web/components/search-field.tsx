import { cn } from "cn";
import { SearchIcon, XIcon } from "lucide-react";
import type { KeyboardEvent } from "react";
import { Button } from "@/web/components/ui/button.tsx";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
} from "@/web/components/ui/input-group.tsx";

/** Finds things in what is on the page. Escape and the button at its end clear it. */
export function SearchField({
  label,
  placeholder = label,
  value,
  onChange,
  onEnter,
  className,
}: {
  /** For example "Filter apps". */
  label: string;
  placeholder?: string;
  value: string;
  onChange: (value: string) => void;
  /** Without this, Enter puts the keyboard of a phone away. */
  onEnter?: (event: KeyboardEvent<HTMLInputElement>) => void;
  className?: string;
}) {
  return (
    <InputGroup className={cn("w-auto grow basis-36 bg-card", className)}>
      <InputGroupInput
        aria-label={label}
        placeholder={placeholder}
        enterKeyHint={onEnter ? "search" : "done"}
        autoComplete="off"
        autoCapitalize="off"
        spellCheck={false}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            if (onEnter) onEnter(event);
            else event.currentTarget.blur();
          }
          if (event.key === "Escape" && value) {
            // Or it would also close the panel that the field is in.
            event.preventDefault();
            event.stopPropagation();
            onChange("");
          }
        }}
      />
      <InputGroupAddon>
        <SearchIcon aria-hidden />
      </InputGroupAddon>
      {value && (
        <InputGroupAddon align="inline-end">
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label="Clear search"
            onClick={(event) => {
              // The button goes away, and the keyboard would lose its place.
              event.currentTarget
                .closest("[data-slot=input-group]")
                ?.querySelector("input")
                ?.focus();
              onChange("");
            }}
          >
            <XIcon />
          </Button>
        </InputGroupAddon>
      )}
    </InputGroup>
  );
}
