import { type ReactNode, useState } from "react";
import { Button } from "@/web/components/ui/button.tsx";

/** Shows the first entries of a long list, and the others when someone asks for them. */
export function ShowMore<T>({
  items,
  limit,
  what,
  children,
}: {
  items: T[];
  limit: number;
  /** The entries in words, for example "apps". */
  what: string;
  children: (shown: T[]) => ReactNode;
}) {
  const [all, setAll] = useState(false);
  // A button that hides a single entry takes as much room as the entry.
  if (items.length <= limit + 1) return children(items);
  return (
    <>
      {children(all ? items : items.slice(0, limit))}
      <div className="px-1.5 pt-1.5">
        <Button
          variant="ghost"
          aria-expanded={all}
          onClick={() => setAll(!all)}
          className="w-full text-muted-foreground aria-expanded:bg-transparent"
        >
          {all ? "Show fewer" : `Show all ${items.length} ${what}`}
        </Button>
      </div>
    </>
  );
}
