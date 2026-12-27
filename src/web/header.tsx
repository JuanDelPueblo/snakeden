import { GitCompareArrowsIcon, InboxIcon, SearchIcon } from "lucide-react";
import { Link, useLocation } from "wouter";
import { Mark } from "@/web/components/mark.tsx";
import { Button, buttonVariants } from "@/web/components/ui/button.tsx";
import { useDen } from "@/web/live.ts";

export function Header({
  onSearch,
  onSearchIntent,
}: {
  onSearch: () => void;
  onSearchIntent?: () => void;
}) {
  return (
    <header className="mx-auto flex h-14 w-full max-w-6xl items-center gap-2 px-4 short-landscape:h-11 md:px-8">
      <Link
        href="/"
        aria-label="SnakeDen, go to Home"
        className="flex h-11 items-center gap-2 rounded-md font-semibold sidebar:hidden"
      >
        <Mark className="size-6 text-primary" />
        SnakeDen
      </Link>
      <button
        type="button"
        onClick={onSearch}
        onMouseEnter={onSearchIntent}
        onFocus={onSearchIntent}
        aria-keyshortcuts="/ Control+K Meta+K"
        className="hidden h-9 w-72 items-center gap-2 rounded-lg border border-input/80 bg-card px-3 text-muted-foreground transition-colors pointer-coarse:h-11 hover:border-input hover:bg-popover sidebar:flex"
      >
        <SearchIcon aria-hidden className="size-4" />
        Search
        <kbd
          aria-hidden
          className="ml-auto rounded-sm bg-muted px-1.5 py-0.5 font-sans text-xs"
        >
          /
        </kbd>
      </button>
      <div className="ml-auto flex items-center gap-1">
        <ConfigChip />
        <InboxLink />
        <Button
          variant="ghost"
          size="icon"
          aria-label="Search"
          onClick={onSearch}
          onMouseEnter={onSearchIntent}
          onFocus={onSearchIntent}
          className="-mr-1.5 size-9 pointer-coarse:size-11 sidebar:hidden"
        >
          <SearchIcon className="size-5" />
        </Button>
      </div>
    </header>
  );
}

function InboxLink() {
  const unread = useDen("notifications")?.unread ?? 0;
  const [path] = useLocation();
  return (
    <Link
      href="/inbox"
      aria-current={path === "/inbox" ? "page" : undefined}
      aria-label={unread ? `Inbox, ${unread} unread` : "Inbox"}
      title="Inbox"
      className={buttonVariants({
        variant: "ghost",
        size: "icon",
        className:
          "relative size-9 pointer-coarse:size-11 aria-current:bg-accent aria-current:text-accent-foreground",
      })}
    >
      <InboxIcon aria-hidden className="size-5" />
      {unread > 0 && (
        <span
          aria-hidden
          className="absolute -top-1 -right-1 grid h-[1.125rem] min-w-[1.125rem] place-items-center rounded-full bg-primary px-1 text-[0.6875rem] leading-none font-semibold text-primary-foreground ring-2 ring-background pointer-coarse:top-0 pointer-coarse:right-0"
        >
          {unread > 99 ? "99+" : unread}
        </span>
      )}
    </Link>
  );
}

/** Shown only while Git holds something that the servers don't have yet. */
function ConfigChip() {
  const count = (useDen("configSources") ?? []).reduce(
    (sum, { changes }) => sum + changes.length,
    0,
  );
  const [path] = useLocation();
  if (count === 0 || path === "/config") return null;
  return (
    <Link
      href="/config"
      className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-input/80 bg-card px-2.5 text-compact whitespace-nowrap transition-colors min-[28rem]:px-3 pointer-coarse:h-11 hover:border-input hover:bg-popover"
    >
      <GitCompareArrowsIcon
        aria-hidden
        className="size-4 text-muted-foreground"
      />
      <span>
        {count}
        <span className="max-[28rem]:sr-only">
          {" "}
          config {count === 1 ? "change" : "changes"}
        </span>
      </span>
    </Link>
  );
}
