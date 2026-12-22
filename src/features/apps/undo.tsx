import { Undo2Icon } from "lucide-react";
import type { App, AppUndo, AppUpdate, Operation } from "@/core/types.ts";
import { send, useAction } from "@/web/api.ts";
import { confirm } from "@/web/components/confirm.tsx";
import { ProblemNote } from "@/web/components/notes.tsx";
import { useNow } from "@/web/components/relative-time.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { Spinner } from "@/web/components/spinner.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import { toast } from "@/web/components/ui/toast.tsx";
import { useRunningOperation } from "@/web/live.ts";
import { useAppsOutdated } from "@/web/problems.ts";
import { aboutUndo, needsAttention, otherChangesText } from "./describe.ts";

const path = "/api/apps/undo";

/** Whether a change is going back, or giving that up. */
export const isUndoing = ({ action }: Pick<Operation, "action">): boolean =>
  action === "undo" || action === "stop-undo";

/** Whether going back is what to do next, and not only something that can be done. */
export const isUndoNext = (app: App): boolean =>
  app.undo !== undefined &&
  (app.undo.unfinished === true || needsAttention(app));

/** Takes the last update back. The den offers it as long as nothing else has changed the version. */
export function UndoCard({ app, undo }: { app: App; undo: AppUndo }) {
  const now = useNow();
  const operation = useRunningOperation(app.id);
  const isOld = useAppsOutdated() !== undefined;
  const plain = useAction(path);
  const { version, from, restoresData, unfinished } = undo;
  // The state of the app shows the steps then.
  if (operation && (unfinished || isUndoing(operation))) return null;

  const others = app.settingsInGit?.otherChanges ?? app.otherChanges;
  const body = { id: app.id, undo: undo.id, otherChanges: others?.id };
  const disabled = isOld || operation !== undefined || plain.pending;

  if (unfinished) {
    const askStop = () =>
      confirm({
        title: "Stop going back?",
        description: [
          `${app.name} stays on ${from}, or on ${version} if Git has that already.`,
          restoresData && "Its data may be from before the update.",
        ]
          .filter(Boolean)
          .join(" "),
        action: "Stop going back",
        run: async () => {
          const { text } = await send<{ text: string }>(`${path}/stop`, {
            id: app.id,
            undo: undo.id,
          });
          // It says which version and data the app has now, so it stays until someone has read it.
          toast.add({
            type: "success",
            title: `${app.name} isn't going back anymore`,
            description: text,
            timeout: 0,
          });
        },
      });
    return (
      <ProblemNote
        title={`${app.name} hasn't gone back to ${version} yet`}
        action={
          <div className="flex flex-wrap gap-2">
            <Button
              disabled={disabled}
              focusableWhenDisabled
              onClick={() => void plain.run(body)}
            >
              {plain.pending ? <Spinner /> : <Undo2Icon />}
              Continue going back
            </Button>
            <Button
              variant="outline"
              disabled={disabled}
              focusableWhenDisabled
              onClick={askStop}
            >
              Stop going back
            </Button>
          </div>
        }
      >
        {/* It can still run, for example when only its version was to change. */}
        {app.state === "stopped" && "It can't start before that."}
      </ProblemNote>
    );
  }

  const ask = () =>
    confirm({
      title: `Go back to ${version}?`,
      description: [
        `${app.name} goes from ${from} to ${version}, and stops meanwhile.`,
        aboutUndo(undo, "Its", now),
        others && otherChangesText,
      ]
        .filter(Boolean)
        .join(" "),
      // "Go back" alone, next to "Cancel", could also mean leaving the question.
      action: "Go back to old version",
      destructive: restoresData,
      run: () => send(path, body),
    });
  return (
    <SectionCard title={`Go back to ${version}`}>
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
        <p className="min-w-0 grow basis-60 text-muted-foreground [overflow-wrap:anywhere]">
          {aboutUndo(undo, "The app's", now)}
        </p>
        <Button
          variant={isUndoNext(app) ? "default" : "outline"}
          disabled={disabled}
          focusableWhenDisabled
          onClick={ask}
          className="max-sm:grow"
        >
          <Undo2Icon />
          Go back to old version
        </Button>
      </div>
    </SectionCard>
  );
}

/** Someone went back from this version, and may have changed their mind. */
export function AllowButton({
  app,
  version,
}: {
  app: App;
  /** A proposal, or the versions that Git has without one. */
  version: { update: AppUpdate["id"] } | Required<Pick<App, "blocked">>;
}) {
  const { run, pending } = useAction("/api/apps/allow");
  const isOld = useAppsOutdated() !== undefined;
  return (
    <Button
      size="sm"
      variant="outline"
      disabled={pending || isOld}
      focusableWhenDisabled
      onClick={() => void run({ id: app.id, ...version })}
    >
      {pending && <Spinner />}
      Allow this version
    </Button>
  );
}
