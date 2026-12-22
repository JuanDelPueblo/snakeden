import { cn } from "cn";
import type { ReactNode } from "react";
import { Link, useParams } from "wouter";
import { PageHeader } from "@/web/components/page-header.tsx";
import { useDen } from "@/web/live.ts";
import { NotFoundScreen } from "@/web/not-found.tsx";
import { AttentionList } from "./attention-list.tsx";
import { Inbox } from "./inbox.tsx";
import { OperationList } from "./operation-list.tsx";

export default function ActivityScreen() {
  const { view } = useParams<{ view?: string }>();
  const unread = useDen("notifications")?.unread ?? 0;
  if (view !== undefined && view !== "history") return <NotFoundScreen />;
  return (
    <>
      <PageHeader title="Activity" />
      <div className="flex flex-col gap-4">
        <AttentionList />
        <div className="rounded-2xl border bg-card pb-1.5">
          <nav aria-label="Activity" className="mb-3 flex gap-5 border-b px-4">
            <Tab href="/activity" current={view === undefined}>
              Messages
              {unread > 0 && (
                <span className="font-normal text-muted-foreground">
                  {unread}
                  <span className="sr-only"> unread</span>
                </span>
              )}
            </Tab>
            <Tab href="/activity/history" current={view === "history"}>
              History
            </Tab>
          </nav>
          {view === "history" ? <OperationList /> : <Inbox />}
        </div>
      </div>
    </>
  );
}

function Tab({
  href,
  current,
  children,
}: {
  href: string;
  current: boolean;
  children: ReactNode;
}) {
  return (
    <Link
      href={href}
      aria-current={current ? "page" : undefined}
      className={cn(
        "-mb-px flex h-12 items-center gap-1.5 border-b-2 text-base font-semibold transition-colors",
        current
          ? "border-primary"
          : "border-transparent text-muted-foreground hover:text-foreground",
      )}
    >
      {children}
    </Link>
  );
}
