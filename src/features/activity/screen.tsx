import { SettingsIcon } from "lucide-react";
import { Link, useParams } from "wouter";
import { PageHeader } from "@/web/components/page-header.tsx";
import { Card } from "@/web/components/section-card.tsx";
import { Tab, TabCount, Tabs } from "@/web/components/tabs.tsx";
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
        className="mb-4 gap-3 overflow-x-auto max-[24rem]:gap-2.5 sm:gap-5 max-[24rem]:[&>a]:gap-1 max-[24rem]:[&>a]:text-sm"
      >
        <Tab href="/activity/problems" current={view === "problems"}>
          Problems
          {problems.length > 0 && (
            <TabCount
              tone={
                problems.some(({ level }) => level === "critical")
                  ? "critical"
                  : "warning"
              }
            >
              {problems.length}
              <span className="sr-only"> active</span>
            </TabCount>
          )}
        </Tab>
        <Tab href="/activity" current={view === undefined}>
          Notifications
          {unread > 0 && (
            <TabCount tone="primary">
              {unread}
              <span className="sr-only"> unread</span>
            </TabCount>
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
