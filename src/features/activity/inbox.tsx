import { cn } from "cn";
import { CheckCheckIcon, CloudOffIcon, InboxIcon } from "lucide-react";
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
import { Choice } from "@/web/components/choice.tsx";
import { ExpandableRow } from "@/web/components/expandable-row.tsx";
import { RowTime } from "@/web/components/list.tsx";
import { EmptyState } from "@/web/components/notes.tsx";
import { ListSkeleton } from "@/web/components/skeletons.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import { useIsLost } from "@/web/connection-note.tsx";
import { useDen, useLive } from "@/web/live.ts";
import { ClockTime, Days, LoadMore } from "./days.tsx";
import { usePages } from "./pages.ts";

/** Messages from ntfy, alerts and other news in one timeline. */
export function Inbox() {
  const [source, setSource] = useState("");
  const connected = useLive("connected");
  const isLost = useIsLost();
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
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 pt-3 pb-3">
        <SourceFilter source={source} onChange={setSource} />
        <Button
          variant="ghost"
          disabled={!hasUnread || readAll.pending}
          focusableWhenDisabled
          onClick={() => readAll.run(source ? { source } : {})}
          className="-mr-2"
        >
          <CheckCheckIcon />
          Mark all as read
        </Button>
      </div>
      {!entries && !pages.problem && !isLost && <ListSkeleton />}
      {!entries && isLost && (
        <EmptyState
          icon={<CloudOffIcon />}
          title="Notifications need a connection"
        />
      )}
      {entries?.length === 0 && (
        <EmptyState
          icon={<InboxIcon />}
          title={
            source
              ? "No notifications from this source yet"
              : "No notifications yet"
          }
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
  return (
    <ExpandableRow
      icon={<NotificationIcon notification={notification} />}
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
        // A narrow row needs its whole width for the title.
        <RowTime className="@2xl:hidden">
          {origin && `${origin}, `}
          <ClockTime at={at} />
        </RowTime>
      }
      trailing={
        <RowTime className="hidden max-w-60 gap-3 @2xl:flex">
          {origin && <span className="truncate">{origin}</span>}
          <ClockTime at={at} />
        </RowTime>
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
  const connected = useLive("connected");
  const [sources, setSources] = useState<NotificationSource[]>([]);
  useEffect(() => {
    if (!connected) return;
    load<NotificationSource[]>("/api/notifications/sources")
      .then(setSources)
      // The list below says what is wrong.
      .catch(() => {});
  }, [connected]);
  return (
    <Choice
      label="Source"
      all="All sources"
      options={sources}
      value={source}
      onChange={onChange}
    />
  );
}
