import { cn } from "cn";
import {
  CheckCheckIcon,
  ChevronDownIcon,
  CloudOffIcon,
  InboxIcon,
} from "lucide-react";
import { useEffect, useState } from "react";
import {
  NotificationContent,
  NotificationIcon,
} from "@/features/notifications/notification-content.tsx";
import type {
  Notification,
  NotificationPage,
  NotificationSource,
} from "@/features/notifications/shared.ts";
import { load, send, useAction } from "@/web/api.ts";
import { ExpandableRow } from "@/web/components/expandable-row.tsx";
import { EmptyState } from "@/web/components/notes.tsx";
import { ListSkeleton } from "@/web/components/skeletons.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import { formatDate, formatTime } from "@/web/format.ts";
import { useDen, useLive } from "@/web/live.ts";
import { Days, LoadMore } from "./days.tsx";
import { usePages } from "./pages.ts";

/** Messages from ntfy, alerts and other news in one timeline. */
export function Inbox() {
  const [source, setSource] = useState("");
  const { connected } = useLive();
  const count = useDen("notifications");
  const readAll = useAction("/api/notifications/read-all");
  const pages = usePages<Notification, string>({
    version: source,
    revision: count?.revision,
    enabled: connected,
    async load(before) {
      const query = new URLSearchParams();
      if (source) query.set("source", source);
      if (before) query.set("before", before);
      const page = await load<NotificationPage>(`/api/notifications?${query}`);
      return { entries: page.notifications, next: page.next };
    },
  });
  const { entries } = pages;
  // With a filter, only the pages on screen are known.
  const hasUnread =
    (source === "" && (count?.unread ?? 0) > 0) ||
    entries?.some(({ read }) => !read);

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 pb-3">
        <SourceFilter source={source} onChange={setSource} />
        <Button
          variant="ghost"
          size="sm"
          disabled={!hasUnread || readAll.pending}
          onClick={() => readAll.run(source ? { source } : {})}
          className="-mr-2"
        >
          <CheckCheckIcon />
          Mark all as read
        </Button>
      </div>
      {!entries && !pages.problem && connected && <ListSkeleton />}
      {!entries && !connected && (
        <EmptyState
          icon={<CloudOffIcon />}
          title="Messages need a connection"
        />
      )}
      {entries?.length === 0 && (
        <EmptyState
          icon={<InboxIcon />}
          title={source ? "Nothing from this source yet" : "No messages yet"}
        />
      )}
      <Days
        entries={entries ?? []}
        at={({ at }) => at}
        row={(notification) => (
          <NotificationRow key={notification.id} notification={notification} />
        )}
      />
      <LoadMore {...pages} />
    </>
  );
}

function NotificationRow({ notification }: { notification: Notification }) {
  const { id, title, text, at, read, source, resolvedAt } = notification;
  const topic = source.match(/^topic:(.*)/s)?.[1];
  // A message without a title already has the topic there.
  const origin = resolvedAt ? "Resolved" : topic === title ? undefined : topic;
  const time = (
    <time dateTime={at} title={formatDate(at)}>
      {formatTime(at)}
    </time>
  );
  return (
    <ExpandableRow
      icon={
        <span className={cn(text && "mt-0.5 self-start")}>
          <NotificationIcon notification={notification} />
        </span>
      }
      title={
        <span className={cn("block", read && "font-normal")}>
          {!read && (
            <>
              <span
                aria-hidden
                className="mr-2 inline-block size-2 rounded-full bg-primary align-[0.06em]"
              />
              <span className="sr-only">Unread: </span>
            </>
          )}
          {title}
        </span>
      }
      preview={text}
      detail={
        <span className="md:hidden">
          {origin && `${origin}, `}
          {time}
        </span>
      }
      trailing={
        <span className="flex max-w-60 shrink-0 gap-3 text-muted-foreground max-md:hidden">
          <span className="truncate">{origin}</span>
          {time}
        </span>
      }
      onOpen={() => {
        // It stays unread when the den can't be reached, which is no reason to disturb anyone.
        if (!read) {
          send("/api/notifications/read", { ids: [id] }).catch(() => {});
        }
      }}
    >
      <div className="pr-4 pb-4 pl-11">
        <NotificationContent notification={notification} />
      </div>
    </ExpandableRow>
  );
}

function SourceFilter({
  source,
  onChange,
}: {
  source: string;
  onChange: (source: string) => void;
}) {
  const { connected } = useLive();
  const [sources, setSources] = useState<NotificationSource[]>([]);
  useEffect(() => {
    if (!connected) return;
    load<NotificationSource[]>("/api/notifications/sources")
      .then(setSources)
      // The list below says what is wrong.
      .catch(() => {});
  }, [connected]);
  return (
    <div className="relative">
      <select
        aria-label="Show messages from"
        value={source}
        onChange={(event) => onChange(event.target.value)}
        className="h-7 max-w-56 cursor-pointer appearance-none truncate rounded-lg border bg-background pr-8 pl-2.5 text-[0.8rem] font-medium outline-none hover:bg-muted focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 dark:bg-popover pointer-coarse:h-9"
      >
        <option value="">All sources</option>
        {sources.map(({ id, name }) => (
          <option key={id} value={id}>
            {name}
          </option>
        ))}
      </select>
      <ChevronDownIcon
        aria-hidden
        className="pointer-events-none absolute top-1/2 right-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
      />
    </div>
  );
}
