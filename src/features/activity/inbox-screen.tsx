import { CloudOffIcon, HistoryIcon, InboxIcon } from "lucide-react";
import { useId, useRef, useState } from "react";
import { Link } from "wouter";
import { Problem } from "@/core/drivers.ts";
import type {
  Notification,
  NotificationPage,
} from "@/features/notifications/shared.ts";
import { load, send } from "@/web/api.ts";
import { EmptyState } from "@/web/components/notes.tsx";
import { PageHeader } from "@/web/components/page-header.tsx";
import { RelativeTime } from "@/web/components/relative-time.tsx";
import { Card } from "@/web/components/section-card.tsx";
import { ListSkeleton } from "@/web/components/skeletons.tsx";
import { Spinner } from "@/web/components/spinner.tsx";
import { Button, buttonVariants } from "@/web/components/ui/button.tsx";
import { toast } from "@/web/components/ui/toast.tsx";
import { useIsLost } from "@/web/connection-note.tsx";
import { useDen, useLive } from "@/web/live.ts";
import { LoadMore } from "./days.tsx";
import { NotificationRow } from "./inbox.tsx";
import { usePages } from "./pages.ts";

/** The messages that are still in the inbox, newest first. */
export default function InboxScreen() {
  const connected = useLive("connected");
  const isLost = useIsLost();
  const revision = useDen("notifications")?.revision;
  const pages = usePages<Notification, string>({
    version: "inbox",
    revision,
    enabled: connected,
    async load(before) {
      const query = new URLSearchParams({ inbox: "1" });
      if (before) query.set("before", before);
      const page = await load<NotificationPage>(`/api/notifications?${query}`);
      return { entries: page.notifications, next: page.next };
    },
  });
  const { entries, refresh } = pages;
  const [pending, setPending] = useState<number | "all">();
  const list = useRef<HTMLUListElement>(null);
  const more = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLDivElement>(null);
  const clearHint = useId();
  const isEmpty = entries?.length === 0 && !pages.problem;
  const canClear = !!entries?.length && pending === undefined;

  async function dismiss(notification?: Notification) {
    if (pending !== undefined) return;
    const messages = entries ?? [];
    const index = messages.findIndex(({ id }) => id === notification?.id);
    const next = notification
      ? (messages[index + 1] ?? messages[index - 1])
      : undefined;
    const trigger = document.activeElement;
    setPending(notification?.id ?? "all");
    try {
      if (notification) {
        await send("/api/notifications/dismiss", { id: notification.id });
      } else {
        await send("/api/notifications/clear");
        toast.add({ type: "success", title: "Inbox cleared" });
      }
      // The event can arrive on either side of the response. Ask for current rows
      // instead of hiding IDs that may already have new messages.
      if (!heading.current) return;
      refresh();
      if (
        trigger !== document.activeElement &&
        document.activeElement !== document.body
      )
        return;
      const neighbor =
        next &&
        list.current?.querySelector<HTMLElement>(
          `[data-notification-id="${next.id}"] [data-row-toggle]`,
        );
      const target =
        neighbor ||
        (notification && more.current?.querySelector<HTMLElement>("button")) ||
        heading.current.querySelector<HTMLElement>("h1");
      target?.focus();
    } catch (error) {
      if (!(error instanceof Problem)) throw error;
      toast.add({ type: "error", title: error.message });
    } finally {
      setPending(undefined);
    }
  }

  return (
    <>
      <div ref={heading}>
        <PageHeader
          title="Inbox"
          corner={
            <Link
              href="/activity"
              className={buttonVariants({
                variant: "outline",
                size: "sm",
                className: "max-sm:min-w-11",
              })}
            >
              <HistoryIcon aria-hidden />
              <span className="max-sm:sr-only">Notification history</span>
              <span className="sr-only"> in Activity</span>
            </Link>
          }
        />
      </div>
      <Card>
        <div className="flex items-center justify-between gap-3 border-b border-border/60 py-3">
          <span className="text-sm text-muted-foreground">
            Dismissed messages remain in Activity.
          </span>
          <Button
            variant="ghost"
            size="sm"
            disabled={!canClear}
            focusableWhenDisabled
            aria-describedby={clearHint}
            onClick={() => void dismiss()}
            className="-mr-2 shrink-0"
          >
            {pending === "all" && <Spinner />}
            Clear all
          </Button>
          <span id={clearHint} className="sr-only">
            Clears the entire Inbox, including older messages.
          </span>
        </div>
        {!entries && !pages.problem && !isLost && <ListSkeleton />}
        {!entries && !pages.problem && isLost && (
          <EmptyState
            icon={<CloudOffIcon />}
            title="Inbox needs a connection"
          />
        )}
        {isEmpty && <EmptyState icon={<InboxIcon />} title="Inbox is empty" />}
        {entries && entries.length > 0 && (
          <ul
            ref={list}
            aria-label="Inbox messages"
            className="divide-y divide-border/70"
          >
            {entries.map((notification) => (
              <NotificationRow
                key={notification.id}
                notification={notification}
                time={<RelativeTime at={notification.at} />}
                onDismiss={dismiss}
                dismissDisabled={pending !== undefined}
              />
            ))}
          </ul>
        )}
        <div ref={more}>
          <LoadMore {...pages} />
        </div>
      </Card>
    </>
  );
}
