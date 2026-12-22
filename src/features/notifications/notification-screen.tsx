import { useEffect, useState } from "react";
import { Redirect, useParams } from "wouter";
import { Problem } from "@/core/drivers.ts";
import { load, send } from "@/web/api.ts";
import { ProblemNote } from "@/web/components/notes.tsx";
import { PageHeader } from "@/web/components/page-header.tsx";
import { Card } from "@/web/components/section-card.tsx";
import { CardSkeleton } from "@/web/components/skeletons.tsx";
import { useIsLost } from "@/web/connection-note.tsx";
import { formatDate } from "@/web/format.ts";
import { useDen, useLive } from "@/web/live.ts";
import { NotFoundScreen } from "@/web/not-found.tsx";
import {
  NotificationContent,
  NotificationIcon,
} from "./notification-content.tsx";
import type { Notification } from "./shared.ts";

const back = { href: "/activity", label: "Activity" };

/** What a tap on a notification of the device opens. */
export default function NotificationScreen() {
  const { id } = useParams<{ id?: string }>();
  if (id === undefined) return <Redirect to="/activity" replace />;
  // Another one is another page, so nothing of the last one stays.
  return <NotificationPage key={id} id={id} />;
}

/** Resolves once someone can see the page. In the background, nobody has read it. */
function isVisible(): Promise<void> {
  return new Promise((resolve) => {
    function check() {
      if (document.visibilityState !== "visible") return;
      document.removeEventListener("visibilitychange", check);
      resolve();
    }
    document.addEventListener("visibilitychange", check);
    check();
  });
}

function NotificationPage({ id }: { id: string }) {
  const revision = useDen("notifications")?.revision;
  const connected = useLive("connected");
  const isLost = useIsLost();
  const [notification, setNotification] = useState<Notification>();
  const [problem, setProblem] = useState<Problem>();

  useEffect(() => {
    if (!connected) return;
    let left = false;
    void (async () => {
      try {
        const found = await load<Notification>(
          `/api/notifications/one?${new URLSearchParams({ id })}`,
        );
        if (left) return;
        setNotification(found);
        setProblem(undefined);
        if (!found.read) {
          await isVisible();
          if (left) return;
          await send("/api/notifications/read", { ids: [found.id] });
        }
      } catch (error) {
        if (!(error instanceof Problem)) throw error;
        if (!left) setProblem(error);
      }
    })();
    return () => {
      left = true;
    };
  }, [id, connected, revision]);

  if (problem?.status === 404) {
    return (
      <NotFoundScreen
        title="This notification is gone"
        back={{ href: back.href, label: "Go to Activity" }}
      />
    );
  }
  if (!notification) {
    return (
      <>
        <PageHeader title="Notification" back={back} />
        {problem || isLost ? (
          <ProblemNote>
            {problem?.message ??
              "Couldn't load this notification without a connection."}
          </ProblemNote>
        ) : (
          <CardSkeleton cards={1} />
        )}
      </>
    );
  }
  return (
    <>
      <PageHeader
        title={notification.title}
        icon={
          <span className="mt-2 self-start">
            <NotificationIcon notification={{ ...notification, read: false }} />
          </span>
        }
        description={formatDate(notification.at)}
        back={back}
      />
      <Card className="max-w-3xl p-4">
        <NotificationContent notification={notification} />
      </Card>
    </>
  );
}
