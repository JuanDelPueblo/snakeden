import { Undo2Icon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { App, EarlierState, Operation } from "@/core/types.ts";
import { send } from "@/web/api.ts";
import { confirm } from "@/web/components/confirm.tsx";
import { List, ListRow } from "@/web/components/list.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { ShowMore } from "@/web/components/show-more.tsx";
import { Spinner } from "@/web/components/spinner.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import { formatRecoveryTime } from "@/web/format.ts";
import { useDen } from "@/web/live.ts";
import { useAppChange } from "./actions.ts";
import { readImage } from "./describe.ts";

const shownCount = 3;

const beforeWhat: Record<EarlierState["before"], string> = {
  update: "before an update",
  undo: "before going back",
  restore: "before a backup restore",
};

/** The moments that an app can go back to, with its data. */
export function EarlierCard({ app }: { app: App }) {
  const { disabled, operation } = useAppChange(app);
  const machine = useDen("machines")?.find(({ id }) => id === app.machineId);
  const machineName = machine?.name ?? app.machineId;
  const operations = useDen("operations");
  const [pending, setPending] = useState<{
    stateId: string;
    operationId?: string;
  }>();
  const pendingOperation = pending?.operationId
    ? operations?.find(({ id }) => id === pending.operationId)
    : undefined;
  const sawRunning = useRef(false);
  if (pending?.operationId && operation?.id === pending.operationId) {
    sawRunning.current = true;
  }
  const isPendingDone =
    (pendingOperation !== undefined && pendingOperation.status !== "running") ||
    (sawRunning.current && operation?.id !== pending?.operationId);
  useEffect(() => {
    if (isPendingDone) {
      sawRunning.current = false;
      setPending(undefined);
    }
  }, [isPendingDone]);
  const { earlier = [], installed } = app;
  if (earlier.length === 0 || !installed) return null;

  function ask({ id, before }: EarlierState, saved: string) {
    confirm({
      title: `Take ${app.name} back to ${saved}?`,
      description: `Restore ${saved} and its data on ${machineName}, saved ${beforeWhat[before]}. Newer data will be replaced. You can undo this in Earlier states.`,
      action: "Go back",
      destructive: true,
      run: async () => {
        setPending({ stateId: id });
        try {
          const started = await send<Operation>("/api/apps/undo", {
            id: app.id,
            earlier: id,
            installed,
          });
          if (started.status === "running") {
            setPending({ stateId: id, operationId: started.id });
          } else {
            setPending(undefined);
          }
          return started;
        } catch (error) {
          setPending(undefined);
          throw error;
        }
      },
    });
  }

  return (
    <SectionCard title="Earlier states" padded={false}>
      <ShowMore items={earlier} limit={shownCount} what="states">
        {(shown) => (
          <List>
            {shown.map((state) => {
              const version = versionOf(app, state);
              const date = formatRecoveryTime(state.at);
              const saved = version ? `version ${version} from ${date}` : date;
              const isPending = pending?.stateId === state.id && !isPendingDone;
              return (
                <ListRow
                  key={state.id}
                  title={date}
                  detail={[
                    version && `Version ${version}`,
                    beforeWhat[state.before],
                  ]
                    .filter(Boolean)
                    .join(", ")}
                  actions={
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={disabled || pending !== undefined}
                      focusableWhenDisabled
                      aria-label={`Go back to ${saved} on ${machineName}, ${beforeWhat[state.before]}`}
                      onClick={() => ask(state, saved)}
                    >
                      {isPending ? (
                        <span
                          role="status"
                          className="inline-flex items-center gap-1.5"
                        >
                          <Spinner />
                          Going back
                        </span>
                      ) : (
                        <>
                          <Undo2Icon />
                          Go back
                        </>
                      )}
                    </Button>
                  }
                />
              );
            })}
          </List>
        )}
      </ShowMore>
    </SectionCard>
  );
}

/** The version of the first part, which is the one that people know the app by. */
function versionOf({ services }: App, { images }: EarlierState) {
  const main = services[0]?.name;
  const image = images.find(({ service }) => service === main) ?? images[0];
  const { version } = readImage(image?.image ?? "");
  return version;
}
