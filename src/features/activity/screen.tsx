import { SettingsIcon } from "lucide-react";
import { Link, useParams } from "wouter";
import { PageHeader } from "@/web/components/page-header.tsx";
import { Card } from "@/web/components/section-card.tsx";
import { Tab, Tabs } from "@/web/components/tabs.tsx";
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
          <Tabs label="Activity" className="mb-3 px-4">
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
          </Tabs>
          {view === "history" ? <OperationList /> : <Inbox />}
        </Card>
      </div>
    </>
  );
}
