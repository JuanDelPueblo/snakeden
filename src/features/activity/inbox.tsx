import { cn } from "cn";
import {
  CheckCheckIcon,
  ChevronDownIcon,
  CloudOffIcon,
  InboxIcon,
  XIcon,
} from "lucide-react";
import { type ReactNode, useEffect, useId, useState } from "react";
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
import { RowTime } from "@/web/components/list.tsx";
import { EmptyState } from "@/web/components/notes.tsx";
import { ListSkeleton } from "@/web/components/skeletons.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import { useIsLost } from "@/web/connection-note.tsx";
import { useDen, useLive } from "@/web/live.ts";
import { ClockTime, Days, LoadMore } from "./days.tsx";
import { usePages } from "./pages.ts";

/** Messages from ntfy, alerts and other news in one timeline. */
export function NotificationHistory() {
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
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 py-3">
        <SourceFilter source={source} onChange={setSource} />
        <Button
          variant="ghost"
          size="sm"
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
          <NotificationRow
            key={notification.id}
            notification={notification}
            time={<ClockTime at={notification.at} />}
          />
        )}
      />
      <LoadMore {...pages} />
    </>
  );
}

/** One message, shared by Inbox and the complete history in Activity. */
export function NotificationRow({
  notification,
  time,
  onDismiss,
  dismissDisabled,
}: {
  notification: Notification;
  /** When it happened, shown with where it came from. */
  time: ReactNode;
  /** When set, the row offers its own button to dismiss the message. */
  onDismiss?: (notification: Notification) => void;
  dismissDisabled?: boolean;
}) {
  const { id, title, text, source, read, resolvedAt } = notification;
  const [open, setOpen] = useState(false);
  const detailId = useId();
  const topic = source.match(/^topic:(.*)/s)?.[1];
  // A message without a title already has the topic there.
  const origin = resolvedAt ? "Resolved" : topic === title ? undefined : topic;
  return (
    <li
      data-notification-id={id}
      className={cn(
        "min-w-0 pl-3 transition-colors hover:bg-hover has-focus-visible:bg-hover has-[[data-row-toggle]:active]:bg-active",
        onDismiss ? "pr-1.5" : "pr-3",
      )}
    >
      <div className="flex items-center">
        <button
          type="button"
          data-row-toggle=""
          aria-expanded={open}
          aria-controls={detailId}
          onClick={() => {
            // It stays unread when the den can't be reached, which is no reason to disturb anyone.
            if (!open && !read) {
              send("/api/notifications/read", { ids: [id] }).catch(() => {});
            }
            setOpen(!open);
          }}
          className={cn(
            "flex min-w-0 grow items-start gap-3 pl-0 text-left outline-none focus-visible:rounded-lg focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset min-h-12 py-3.5",
            onDismiss ? "pr-2" : "pr-0",
          )}
        >
          <span className="flex h-6 shrink-0 items-center">
            <span className="relative">
              <NotificationIcon notification={notification} />
              {!read && (
                <span
                  aria-hidden
                  className="absolute -top-0.5 -right-0.5 size-2 rounded-full bg-primary ring-2 ring-background"
                />
              )}
            </span>
          </span>
          <span className="flex min-w-0 grow flex-wrap items-baseline gap-x-4 gap-y-0.5">
            <span className="min-w-0 grow basis-40">
              <span
                className={cn(
                  "block font-medium leading-6 [overflow-wrap:anywhere]",
                  read && "font-normal",
                )}
              >
                {!read && <span className="sr-only">Unread: </span>}
                {title}
              </span>
              {!open && text && (
                <span className="mt-0.5 line-clamp-2 text-muted-foreground [overflow-wrap:anywhere]">
                  {text}
                </span>
              )}
              <RowTime className="mt-0.5 block [overflow-wrap:anywhere] @2xl:hidden">
                {origin && `${origin}, `}
                {time}
              </RowTime>
            </span>
            <RowTime className="hidden max-w-60 gap-3 @2xl:flex">
              {origin && <span className="truncate">{origin}</span>}
              {time}
            </RowTime>
          </span>
          <ChevronDownIcon
            aria-hidden
            className={cn(
              "size-4 shrink-0 self-center text-muted-foreground transition-transform",
              open && "rotate-180",
            )}
          />
        </button>
        {onDismiss && (
          <div className="ml-1 shrink-0">
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label={`Dismiss ${title}`}
              title="Dismiss from Inbox"
              disabled={dismissDisabled}
              focusableWhenDisabled
              onClick={() => onDismiss(notification)}
              className="text-muted-foreground hover:text-foreground"
            >
              <XIcon aria-hidden />
            </Button>
          </div>
        )}
      </div>
      <div id={detailId} hidden={!open}>
        {open && (
          <div className="pb-4 pl-7">
            <NotificationContent notification={notification} />
          </div>
        )}
      </div>
    </li>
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
