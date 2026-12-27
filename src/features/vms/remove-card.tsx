import { Trash2Icon } from "lucide-react";
import type { Vm } from "@/core/types.ts";
import { send } from "@/web/api.ts";
import { confirm } from "@/web/components/confirm.tsx";
import { SwitchField } from "@/web/components/form.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { Button } from "@/web/components/ui/button.tsx";

export function RemoveCard({
  vm,
  machine,
  disabled,
}: {
  vm: Vm;
  /** The name of its machine. */
  machine: string;
  disabled: boolean;
}) {
  const { id, name, disk = "", states = [] } = vm;
  // SnakeDen never deletes a disk that is a file.
  const isFile = disk === "" || disk.startsWith("/");
  const withStates =
    states.length === 0
      ? ""
      : `, with its ${states.length === 1 ? "snapshot" : `${states.length} snapshots`}`;

  function ask(keepDisk: boolean) {
    confirm({
      title: `Remove ${name}?`,
      ...(isFile
        ? { ...(disk && { description: `Its disk ${disk} stays.` }) }
        : {
            details: (
              <SwitchField
                label="Keep its disk"
                hint={
                  keepDisk
                    ? `${disk} stays${withStates}.`
                    : `${disk} is deleted for good${withStates}.`
                }
                checked={keepDisk}
                // The button has to say what happens, so this is another question.
                onChange={ask}
              />
            ),
          }),
      action: keepDisk ? "Remove VM" : "Remove VM and disk",
      destructive: true,
      run: () =>
        send("/api/vms/remove", { id, keepDisk, ...(!keepDisk && { disk }) }),
    });
  }

  return (
    <SectionCard title={`Remove from ${machine}`}>
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
        <p className="min-w-0 grow basis-48 text-muted-foreground [overflow-wrap:anywhere]">
          {isFile ? "Its disk stays." : "You choose if its disk stays."}
        </p>
        <Button
          variant="destructive-outline"
          disabled={disabled}
          focusableWhenDisabled
          onClick={() => ask(true)}
        >
          <Trash2Icon />
          Remove VM
        </Button>
      </div>
    </SectionCard>
  );
}
