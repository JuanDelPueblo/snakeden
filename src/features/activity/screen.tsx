import { SettingsIcon } from "lucide-react";
import { Link, useParams } from "wouter";
import { PageHeader } from "@/web/components/page-header.tsx";
import { Card } from "@/web/components/section-card.tsx";
import { Tab, Tabs } from "@/web/components/tabs.tsx";
import { buttonVariants } from "@/web/components/ui/button.tsx";
import { useIsHome } from "@/web/dens.ts";
import { useDen } from "@/web/live.ts";
import { NotFoundScreen } from "@/web/not-found.tsx";
import { useProblems } from "@/web/problems.ts";
import { ProblemsList } from "./attention-list.tsx";
import { NotificationHistory } from "./inbox.tsx";
import { OperationList } from "./operation-list.tsx";

export default function ActivityScreen() {
  const { view } = useParams<{ view?: string }>();
  const unread = useDen("notifications")?.unread ?? 0;
  const isHome = useIsHome();
  const problems = useProblems();
  if (view !== undefined && view !== "history" && view !== "problems")
    return <NotFoundScreen />;
  return (
    <>
      <PageHeader
        title="Activity"
        corner={
          !isHome && (
            <Link
              href="/settings/notifications"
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
      <Tabs
        label="Activity"
        className="mb-4 max-sm:justify-between max-sm:gap-2 max-sm:[&>a]:h-14 max-sm:[&>a]:flex-col max-sm:[&>a]:items-start max-sm:[&>a]:gap-0 max-sm:[&>a]:pt-1 max-sm:[&>a]:text-sm"
      >
        <Tab href="/activity/problems" current={view === "problems"}>
          Problems
          {problems.length > 0 && (
            <span className="text-sm font-normal text-muted-foreground max-sm:text-xs">
              {problems.length} active
            </span>
          )}
        </Tab>
        <Tab href="/activity" current={view === undefined}>
          Notifications
          {unread > 0 && (
            <span className="text-sm font-normal text-muted-foreground max-sm:text-xs">
              {unread} unread
            </span>
          )}
        </Tab>
        <Tab href="/activity/history" current={view === "history"}>
          Changes
        </Tab>
      </Tabs>
      {view === "problems" ? (
        <ProblemsList problems={problems} />
      ) : (
        <Card>
          {view === "history" ? <OperationList /> : <NotificationHistory />}
        </Card>
      )}
    </>
  );
}
