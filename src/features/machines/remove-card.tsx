import { Trash2Icon } from "lucide-react";
import type { Machine } from "@/core/types.ts";
import { send } from "@/web/api.ts";
import { confirm } from "@/web/components/confirm.tsx";
import { OperationProgress } from "@/web/components/operation-progress.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import { toast } from "@/web/components/ui/toast.tsx";
import { useDen } from "@/web/live.ts";
import { thrownOut, useMachineChange } from "./changes.ts";
import { forgetFarewell, sayFarewell } from "./farewells.tsx";
import { whatToStop } from "./words.ts";

export function RemoveCard({ machine }: { machine: Machine }) {
  const { id, name, online } = machine;
  const { isBusy, changeOf } = useMachineChange(machine);
  const operation = changeOf("remove");
  const isOffline = online === false;
  // Nobody can stop anything on a machine that is off, so it can go with all that ran there.
  const own = useDen("apps")?.filter(({ machineId }) => machineId === id) ?? [];
  const apps = own.filter(({ state }) => state !== "stopped");
  const isInUse = apps.length > 0 && !isOffline;
  const dens = useDen("dens");
  const hasHome = dens?.role === "main" && dens.home?.machineId === id;
  const describe = (apps: string) =>
    [own.length > 0 && apps, hasHome && "The home den on it goes too."]
      .filter(Boolean)
      .join(" ") || undefined;
  // It also has a problem while it takes too long.
  const canThrowOut = isInUse || operation?.problem !== undefined;

  async function throwOut() {
    thrownOut.add(id);
    try {
      await send("/api/machines/expel", { id });
    } catch (error) {
      thrownOut.delete(id);
      throw error;
    }
    sayFarewell({ id, name, hasProgram: true, hasHome });
    toast.add({ type: "success", title: `${name} removed` });
  }

  return (
    <SectionCard title="Remove from SnakeDen">
      <div className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
          <p className="min-w-0 grow basis-48 text-muted-foreground [overflow-wrap:anywhere]">
            {isInUse
              ? whatToStop(apps)
              : "Its apps and their data stay on the machine."}
          </p>
          <Button
            variant="destructive-outline"
            disabled={isBusy || isInUse}
            focusableWhenDisabled
            onClick={() =>
              confirm({
                title: `Remove ${name}?`,
                description: describe(
                  "Its apps and their data stay on it, but you can't see or start them here anymore.",
                ),
                action: "Remove machine",
                destructive: true,
                async run() {
                  await send("/api/machines/remove", { id });
                  // Also when nothing is left to do, or a note from another time would come back.
                  if (!isOffline && !hasHome) forgetFarewell(id);
                  else
                    sayFarewell({ id, name, hasProgram: isOffline, hasHome });
                },
              })
            }
          >
            <Trash2Icon />
            Remove machine
          </Button>
        </div>
        {operation && (
          <div className="border-t border-border/60 pt-4">
            <OperationProgress operation={operation} />
          </div>
        )}
        {canThrowOut && (
          <Button
            size="sm"
            variant="ghost"
            className="-ml-2.5 self-start text-destructive hover:bg-destructive-surface/50 hover:text-destructive"
            onClick={() =>
              confirm({
                title: `Remove ${name} anyway?`,
                description: describe(
                  "Its apps keep running, but you can't see or stop them here anymore.",
                ),
                action: "Remove machine",
                destructive: true,
                run: throwOut,
              })
            }
          >
            Remove it anyway
          </Button>
        )}
      </div>
    </SectionCard>
  );
}
