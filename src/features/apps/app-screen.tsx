import { RotateCwIcon, SquareIcon } from "lucide-react";
import { useParams } from "wouter";
import { send, useAction } from "@/web/api.ts";
import { AppIcon } from "@/web/components/app-icon.tsx";
import { confirm } from "@/web/components/confirm.tsx";
import { OperationProgress } from "@/web/components/operation-progress.tsx";
import { PageHeader } from "@/web/components/page-header.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { CardSkeleton } from "@/web/components/skeletons.tsx";
import { StateBadge } from "@/web/components/state-badge.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import { useDen, useRunningOperation } from "@/web/live.ts";
import { NotFoundScreen } from "@/web/not-found.tsx";

const path = "/api/apps/action";

export default function AppScreen() {
  const { machine, name } = useParams<{ machine: string; name: string }>();
  const id = `${machine}/${name}`;
  const apps = useDen("apps");
  const operation = useRunningOperation(id);
  const change = useAction(path);
  const back = { href: "/apps", label: "Apps" };

  const app = apps?.find((one) => one.id === id);
  if (!apps) return <CardSkeleton />;
  if (!app) {
    return (
      <NotFoundScreen
        title="App not found"
        back={{ href: "/apps", label: "Go to Apps" }}
      />
    );
  }

  const busy = operation !== undefined || change.pending;
  return (
    <>
      <PageHeader
        title={app.name}
        icon={<AppIcon name={app.name} src={app.icon} size="lg" />}
        description={app.description}
        back={back}
        actions={
          <>
            {app.actions.includes("restart") && (
              <Button
                variant="outline"
                disabled={busy}
                onClick={() => change.run({ id, action: "restart" })}
              >
                <RotateCwIcon />
                Restart app
              </Button>
            )}
            {app.actions.includes("stop") && (
              <Button
                variant="outline"
                disabled={busy}
                onClick={() =>
                  confirm({
                    title: `Stop ${app.name}?`,
                    action: "Stop app",
                    destructive: true,
                    run: () => send(path, { id, action: "stop" }),
                  })
                }
              >
                <SquareIcon />
                Stop app
              </Button>
            )}
          </>
        }
      />
      <SectionCard title="State">
        {operation ? (
          <OperationProgress operation={operation} />
        ) : (
          <StateBadge state={app.state} />
        )}
      </SectionCard>
    </>
  );
}
