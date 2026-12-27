import { SaveIcon, Trash2Icon, Undo2Icon } from "lucide-react";
import type { Vm, VmSavedState } from "@/core/types.ts";
import { send, useAction } from "@/web/api.ts";
import { confirm } from "@/web/components/confirm.tsx";
import { List, ListRow } from "@/web/components/list.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { ShowMore } from "@/web/components/show-more.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import { formatDate } from "@/web/format.ts";

/** How the disk of a VM was, and the way back to that. */
export function StatesCard({
  vm: { id, name, state: runs },
  states,
  disabled,
}: {
  vm: Vm;
  states: VmSavedState[];
  disabled: boolean;
}) {
  const save = useAction("/api/vms/save");

  const goBack = ({ id: state, at }: VmSavedState) =>
    confirm({
      title: `Take ${name} back to ${formatDate(at)}?`,
      description: `Everything saved since then is gone from ${name}. A snapshot of now is taken first, so you can come back.${runs === "running" ? ` ${name} restarts.` : ""}`,
      action: "Go back",
      destructive: true,
      run: () => send("/api/vms/undo", { id, state }),
    });
  const remove = ({ id: state, at }: VmSavedState) =>
    confirm({
      title: `Delete the snapshot of ${formatDate(at)}?`,
      action: "Delete snapshot",
      destructive: true,
      run: () => send("/api/vms/delete-state", { id, state }),
    });

  return (
    <SectionCard
      title="Snapshots"
      description="On the same disks, so they're no backup"
      padded={false}
      action={
        <Button
          size="sm"
          variant="outline"
          disabled={disabled || save.pending}
          focusableWhenDisabled
          onClick={() => save.run({ id })}
        >
          <SaveIcon />
          Take snapshot
        </Button>
      }
    >
      {states.length === 0 ? (
        <p className="pt-3 pb-4 text-muted-foreground">No snapshots yet</p>
      ) : (
        <ShowMore items={states} limit={3} what="snapshots">
          {(shown) => (
            <List>
              {shown.map((state) => (
                <ListRow
                  key={state.id}
                  title={formatDate(state.at)}
                  detail={state.isBeforeUndo && "Before going back"}
                  actions={
                    <div className="flex gap-2">
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={disabled}
                        focusableWhenDisabled
                        aria-label={`Go back to ${formatDate(state.at)}`}
                        onClick={() => goBack(state)}
                      >
                        <Undo2Icon />
                        Go back
                      </Button>
                      <Button
                        size="icon-sm"
                        variant="ghost"
                        className="text-muted-foreground hover:bg-destructive-surface/60 hover:text-destructive"
                        disabled={disabled}
                        focusableWhenDisabled
                        aria-label={`Delete the snapshot of ${formatDate(state.at)}`}
                        onClick={() => remove(state)}
                      >
                        <Trash2Icon />
                      </Button>
                    </div>
                  }
                />
              ))}
            </List>
          )}
        </ShowMore>
      )}
    </SectionCard>
  );
}
