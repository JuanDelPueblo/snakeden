import { Trash2Icon } from "lucide-react";
import { useState } from "react";
import type { Vm } from "@/core/types.ts";
import { send } from "@/web/api.ts";
import { confirm } from "@/web/components/confirm.tsx";
import { SwitchField } from "@/web/components/form.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { Button } from "@/web/components/ui/button.tsx";

export function RemoveCard({ vm, disabled }: { vm: Vm; disabled: boolean }) {
  const { id, name } = vm;
  function ask() {
    let keepDisk = true;
    confirm({
      title: `Remove ${name}?`,
      details: <KeepDisk onChange={(next) => (keepDisk = next)} />,
      action: "Remove VM",
      destructive: true,
      run: () => send("/api/vms/remove", { id, keepDisk }),
    });
  }
  return (
    <SectionCard title="Remove">
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
        <p className="min-w-0 grow basis-40 text-muted-foreground">
          You choose if its disk stays.
        </p>
        <Button
          variant="outline"
          disabled={disabled}
          focusableWhenDisabled
          onClick={ask}
        >
          <Trash2Icon />
          Remove VM
        </Button>
      </div>
    </SectionCard>
  );
}

function KeepDisk({ onChange }: { onChange: (keepDisk: boolean) => void }) {
  const [keepDisk, setKeepDisk] = useState(true);
  return (
    <SwitchField
      label="Keep its disk"
      hint={
        keepDisk
          ? "It stays on its pool."
          : "Everything on it is deleted for good."
      }
      checked={keepDisk}
      onChange={(next) => {
        setKeepDisk(next);
        onChange(next);
      }}
    />
  );
}
