import { cn } from "cn";
import { ChevronDownIcon } from "lucide-react";
import { type ReactNode, useId, useState } from "react";

/** One thing in a `List` that opens to show more about it. */
export function ExpandableRow({
  anchor,
  icon,
  title,
  detail,
  preview,
  trailing,
  className,
  startsOpen = false,
  onOpen,
  children,
}: {
  /** What an address ends with to lead here. */
  anchor?: string;
  icon?: ReactNode;
  title: ReactNode;
  /** A quieter second line. */
  detail?: ReactNode;
  /** The start of what opens. It makes way for the whole. */
  preview?: ReactNode;
  /** Facts at the end of the row, such as a time. */
  trailing?: ReactNode;
  className?: string;
  startsOpen?: boolean;
  onOpen?: () => void;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(startsOpen);
  const id = useId();
  return (
    <li id={anchor} className={className}>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => {
          if (!open) onOpen?.();
          setOpen(!open);
        }}
        className="relative isolate flex min-h-14 w-full items-center gap-3 px-0 py-2.5 text-left outline-none before:pointer-events-none before:absolute before:-inset-x-2 before:inset-y-0 before:-z-10 before:rounded-lg before:transition-colors hover:before:bg-hover active:before:bg-active focus-visible:before:ring-2 focus-visible:before:ring-ring focus-visible:before:ring-inset in-data-[surface=panel]:px-4 in-data-[surface=panel]:before:inset-x-0 in-data-[surface=panel]:before:rounded-none"
      >
        {/* Next to the title, where a preview follows below it. */}
        {icon && (
          <span className={cn(!open && preview && "mt-0.5 self-start")}>
            {icon}
          </span>
        )}
        <span className="flex min-w-0 grow flex-wrap items-center gap-x-4 gap-y-0.5">
          <span className="min-w-0 grow basis-36">
            <span className="block font-medium [overflow-wrap:anywhere]">
              {title}
            </span>
            {!open && preview && (
              <span className="line-clamp-2 text-muted-foreground [overflow-wrap:anywhere]">
                {preview}
              </span>
            )}
            {detail && (
              <span className="block text-muted-foreground [overflow-wrap:anywhere]">
                {detail}
              </span>
            )}
          </span>
          {trailing}
        </span>
        <ChevronDownIcon
          aria-hidden
          className={cn(
            "size-4 shrink-0 text-muted-foreground transition-transform",
            open && "rotate-180",
          )}
        />
      </button>
      <div id={id} hidden={!open}>
        {open && children}
      </div>
    </li>
  );
}
