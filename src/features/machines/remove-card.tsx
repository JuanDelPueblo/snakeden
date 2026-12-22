import { Trash2Icon } from "lucide-react";
import type { Machine } from "@/core/types.ts";
import { send } from "@/web/api.ts";
import { confirm } from "@/web/components/confirm.tsx";
import { OperationProgress } from "@/web/components/operation-progress.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import { useDen } from "@/web/live.ts";
import { useMachineChange } from "./changes.ts";
import { whatToStop } from "./words.ts";

/** Only for machines that were added in the app. */
export function RemoveCard({ machine }: { machine: Machine }) {
  const { id, name, online } = machine;
  const { isBusy, changeOf } = useMachineChange(machine);
  const operation = changeOf("remove");
  const isOffline = online === false;
  // Nobody can stop anything on a machine that is off, so it can go with all that ran there.
  const own = useDen("apps")?.filter(({ machineId }) => machineId === id) ?? [];
  const apps = own.filter(({ state }) => state !== "stopped");
  const isInUse = apps.length > 0 && !isOffline;
  return (
    <SectionCard title="Remove from SnakeDen">
      <div className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
          <p className="min-w-0 grow basis-60 text-muted-foreground [overflow-wrap:anywhere]">
            {isInUse
              ? whatToStop(apps)
              : "Its apps and their data stay on the machine."}
          </p>
          <Button
            variant="outline"
            disabled={isBusy || isInUse}
            focusableWhenDisabled
            onClick={() =>
              confirm({
                title: `Remove ${name}?`,
                description: isOffline
                  ? "Its apps, their data and SnakeDen's program stay on it. To remove the program, run this on the machine:"
                  : own.length > 0
                    ? "Its apps and their data stay on it, but you can't see or start them here anymore."
                    : undefined,
                details: isOffline && (
                  <code className="block rounded-lg bg-muted px-3 py-2 font-mono text-[0.8125rem] [overflow-wrap:anywhere] select-all">
                    sudo snakeden-helper leave
                  </code>
                ),
                action: "Remove machine",
                destructive: true,
                run: () => send("/api/machines/remove", { id }),
              })
            }
          >
            <Trash2Icon />
            Remove machine
          </Button>
        </div>
        {operation && (
          <div className="border-t pt-4">
            <OperationProgress operation={operation} />
          </div>
        )}
      </div>
    </SectionCard>
  );
}
