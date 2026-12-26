import { cn } from "cn";
import { SettingsIcon } from "lucide-react";
import type { ReactNode } from "react";
import { Link, useParams } from "wouter";
import { PageHeader } from "@/web/components/page-header.tsx";
import { Card } from "@/web/components/section-card.tsx";
import { buttonVariants } from "@/web/components/ui/button.tsx";
import { useIsHome } from "@/web/dens.ts";
import { useDen } from "@/web/live.ts";
import { NotFoundScreen } from "@/web/not-found.tsx";
import { AttentionList } from "./attention-list.tsx";
import { Inbox } from "./inbox.tsx";
import { OperationList } from "./operation-list.tsx";

export default function ActivityScreen() {
  const { view } = useParams<{ view?: string }>();
  const unread = useDen("notifications")?.unread ?? 0;
  const isHome = useIsHome();
  if (view !== undefined && view !== "history") return <NotFoundScreen />;
  return (
    <>
      <PageHeader
        title="Activity"
        corner={
          !isHome && (
            <Link
              href="/settings#notifications"
              className={buttonVariants({
                variant: "outline",
                size: "sm",
                className: "max-sm:min-w-11",
              })}
            >
              <SettingsIcon aria-hidden />
              <span className="max-sm:sr-only">Notification settings</span>
            </Link>
          )
        }
      />
      <div className="flex flex-col gap-4">
        <AttentionList />
        <Card>
          <nav aria-label="Activity" className="mb-3 flex gap-5 border-b px-4">
            <Tab href="/activity" current={view === undefined}>
              Notifications
              {unread > 0 && (
                <span className="text-sm font-normal text-muted-foreground">
                  {unread} unread
                </span>
              )}
            </Tab>
            <Tab href="/activity/history" current={view === "history"}>
              Changes
            </Tab>
          </nav>
          {view === "history" ? <OperationList /> : <Inbox />}
        </Card>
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
