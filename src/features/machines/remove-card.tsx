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
import { whatToStop } from "./words.ts";

const leaveCommand = (
  <code className="block rounded-lg bg-muted px-3 py-2 font-mono text-[0.8125rem] [overflow-wrap:anywhere] select-all">
    sudo snakeden leave
  </code>
);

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
  const homeToo = hasHome ? " The home den on it goes too." : "";
  // It can still have all of this, and only the person can make it worthless.
  const changeAll = `If somebody else may have the machine, replace its tokens for GitHub, Cloudflare, backups and registries${hasHome ? ", and the password and the session key of this den" : ""}.`;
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
    toast.add({ type: "success", title: `${name} removed` });
  }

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
                    ? `Its apps and their data stay on it, but you can't see or start them here anymore.${homeToo}${hasHome ? ` ${changeAll}` : ""}`
                    : undefined,
                details: isOffline && leaveCommand,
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
        {canThrowOut && (
          <Button
            size="sm"
            variant="ghost"
            className="-ml-[11px] self-start"
            onClick={() =>
              confirm({
                title: `Remove ${name} anyway?`,
                description: `${own.length > 0 ? "Its apps keep running, but you can't see or stop them here anymore. " : ""}SnakeDen's program stays on it.${homeToo} ${changeAll} To remove the program, run this on the machine:`,
                details: leaveCommand,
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
