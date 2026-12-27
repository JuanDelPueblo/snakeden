import { Trash2Icon } from "lucide-react";
import { useId, useState } from "react";
import type { App } from "@/core/types.ts";
import { Problem } from "@/core/drivers.ts";
import { load, send } from "@/web/api.ts";
import { joinNames } from "@/web/apps.ts";
import { confirm } from "@/web/components/confirm.tsx";
import { ProblemNote } from "@/web/components/notes.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { Spinner } from "@/web/components/spinner.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import { Switch } from "@/web/components/ui/switch.tsx";
import { TextLink } from "@/web/components/text-link.tsx";
import { useDen } from "@/web/live.ts";
import { machinePath } from "@/web/paths.ts";
import { useAppChange } from "./actions.ts";

type Choices = { keepData: boolean; keepInGit: boolean };

/** Takes an app off its machine and out of Git. One that is only in Git can go from there. */
export function RemoveCard({ app, machine }: { app: App; machine: string }) {
  const { disabled } = useAppChange(app);
  const dens = useDen("dens");
  const { id, name, installed, canRemove } = app;
  const [isAsking, setAsking] = useState(false);
  const isInGit = app.settingsInGit !== undefined;
  const isOnlyInGit = !installed && isInGit;
  if (!isOnlyInGit && (!canRemove || !installed)) return null;

  if (dens?.role === "main" && dens.home?.appId === id) {
    return (
      <SectionCard title={`Remove from ${machine}`}>
        <p className="text-muted-foreground">
          The home den can only be removed on{" "}
          <TextLink href={machinePath(app.machineId)}>
            the page of {machine}
          </TextLink>
          .
        </p>
      </SectionCard>
    );
  }

  async function ask() {
    const query = new URLSearchParams({ id });
    setAsking(true);
    const { names: behind } = await load<{ names?: string[] }>(
      `/api/apps/behind?${query}`,
    ).catch((error: unknown): { names?: string[] } => {
      if (error instanceof Problem) return {};
      throw error;
    });
    setAsking(false);
    const choices: Choices = { keepData: true, keepInGit: false };
    confirm({
      title: `Remove ${name}?`,
      description: isOnlyInGit
        ? "Its files go out of Git, so nobody can install it from there anymore."
        : `The app stops, and goes away from ${machine}.`,
      ...((!isOnlyInGit || behind?.length !== 0) && {
        details: (
          <>
            {!behind && (
              <ProblemNote level="info">
                Nobody can tell now if other apps need {name} for their login.
              </ProblemNote>
            )}
            {behind && behind.length > 0 && (
              <ProblemNote
                title={`Nobody can open ${joinNames(behind)} without it`}
              >
                {name} asks for the login there. Choose something else in the
                settings of {behind.length === 1 ? "that app" : "those apps"}{" "}
                first.
              </ProblemNote>
            )}
            {!isOnlyInGit && (
              <>
                <Choice
                  label="Keep its data"
                  isOn
                  on="The data moves to another folder on the machine. Its earlier states are deleted."
                  off="Its data and its earlier states are deleted for good."
                  onChange={(next) => (choices.keepData = next)}
                />
                {isInGit && (
                  <Choice
                    label="Keep it in Git"
                    on="Lets you install it again with the same settings."
                    off="Its files go out of Git too. The history of Git still has them."
                    onChange={(next) => (choices.keepInGit = next)}
                  />
                )}
              </>
            )}
          </>
        ),
      }),
      action: "Remove app",
      destructive: true,
      run: () =>
        send("/api/apps/remove", {
          ...{ id, installed, keepData: choices.keepData },
          fromGit: isInGit && !choices.keepInGit,
        }),
    });
  }

  return (
    <SectionCard title={`Remove from ${isOnlyInGit ? "Git" : machine}`}>
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
        <p className="min-w-0 grow basis-48 text-muted-foreground [overflow-wrap:anywhere]">
          {isOnlyInGit
            ? "Not installed, but Git has its files."
            : "You choose if its data stays."}
        </p>
        <Button
          variant="destructive-outline"
          disabled={disabled || isAsking}
          focusableWhenDisabled
          onClick={() => void ask()}
        >
          {isAsking ? <Spinner /> : <Trash2Icon />}
          Remove app
        </Button>
      </div>
    </SectionCard>
  );
}

function Choice({
  label,
  isOn = false,
  on,
  off,
  onChange,
}: {
  label: string;
  isOn?: boolean;
  /** What it means. */
  on: string;
  off: string;
  onChange: (isOn: boolean) => void;
}) {
  const [checked, setChecked] = useState(isOn);
  const name = useId();
  const about = useId();
  return (
    <div className="flex items-start justify-between gap-4 py-1.5">
      <div className="min-w-0">
        <p id={name} className="font-medium">
          {label}
        </p>
        <p id={about} className="text-muted-foreground">
          {checked ? on : off}
        </p>
      </div>
      <Switch
        aria-labelledby={name}
        aria-describedby={about}
        checked={checked}
        onCheckedChange={(next) => {
          setChecked(next);
          onChange(next);
        }}
        className="mt-0.5"
      />
    </div>
  );
}
