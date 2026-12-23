import { Trash2Icon } from "lucide-react";
import { useId, useState } from "react";
import type { App } from "@/core/types.ts";
import { send } from "@/web/api.ts";
import { confirm } from "@/web/components/confirm.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import { Switch } from "@/web/components/ui/switch.tsx";
import { useAppChange } from "./actions.ts";

/** Takes an app off its machine. Git still has it, so this is no way to forget it for good. */
export function RemoveCard({ app, machine }: { app: App; machine: string }) {
  const { disabled } = useAppChange(app);
  const { id, name, installed, canRemove } = app;
  if (!canRemove || !installed) return null;

  function ask() {
    let keepData = true;
    confirm({
      title: `Remove ${name}?`,
      description: `It stops, and goes away from ${machine}. Git still has it, so you can install it again.`,
      details: <KeepData onChange={(next) => (keepData = next)} />,
      action: "Remove app",
      destructive: true,
      run: () => send("/api/apps/remove", { id, installed, keepData }),
    });
  }

  return (
    <SectionCard title={`Remove from ${machine}`}>
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
        <p className="min-w-0 grow basis-60 text-muted-foreground">
          You choose if its data stays.
        </p>
        <Button
          variant="outline"
          disabled={disabled}
          focusableWhenDisabled
          onClick={ask}
        >
          <Trash2Icon />
          Remove app
        </Button>
      </div>
    </SectionCard>
  );
}

function KeepData({ onChange }: { onChange: (keepData: boolean) => void }) {
  const [keepData, setKeepData] = useState(true);
  const label = useId();
  const about = useId();
  return (
    <div className="flex items-start justify-between gap-4 py-1">
      <div className="min-w-0">
        <p id={label} className="font-medium">
          Keep its data
        </p>
        <p id={about} className="text-muted-foreground">
          {keepData
            ? "It moves to another folder on the machine. Its earlier states are deleted."
            : "Its data and its earlier states are deleted for good."}
        </p>
      </div>
      <Switch
        aria-labelledby={label}
        aria-describedby={about}
        checked={keepData}
        onCheckedChange={(next) => {
          setKeepData(next);
          onChange(next);
        }}
        className="mt-0.5"
      />
    </div>
  );
}
