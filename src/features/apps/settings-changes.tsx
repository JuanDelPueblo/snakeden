import { useMemo } from "react";
import type { App, Operation } from "@/core/types.ts";
import { unifiedDiff } from "@/core/unified-diff.ts";
import { joinNames } from "@/web/apps.ts";
import { DiffView } from "@/web/components/diff-view.tsx";
import { ProblemNote } from "@/web/components/notes.tsx";
import { OperationProgress } from "@/web/components/operation-progress.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import { parseDiff } from "@/web/diff.ts";
import type { Mistake } from "./compose-check.ts";
import { keepsRunning } from "./keeps-running.ts";
import { fileName, type Review } from "./review.ts";
import { OtherChangesNote, Versions } from "./updates.tsx";

export const changesId = "changes";

/** What would change, line by line, what to know about it, and the one button that does it. */
export function ChangesCard({
  app,
  review,
  operation,
  problem,
  blocked,
  onSave,
  onGoToMistake,
}: {
  app: App;
  review: Review & {
    /** The names of the secrets that get a new value. */
    secrets: string[];
  };
  /** A change of this app that runs now. */
  operation?: Operation;
  /** Why the last try failed. */
  problem?: string;
  /** Why nothing can be saved now, whatever it is. */
  blocked?: string;
  onSave: () => void;
  onGoToMistake: (mistake: Mistake) => void;
}) {
  const { changed, mistakes, missing, exposed, left, secrets } = review;
  const lines = useMemo(
    () =>
      changed.flatMap(({ path, before, after }) => [
        ...(review.isSingle ? [] : [{ kind: "file" as const, text: path }]),
        ...parseDiff(unifiedDiff(before, after)),
      ]),
    [changed, review.isSingle],
  );
  const { otherChanges } = app.settingsInGit ?? {};
  /** Versions that Git has already, so the app starts with them too. */
  const accepted = (app.updates ?? []).filter(
    (update) => update.accepted && !update.settings,
  );
  const isCalm = keepsRunning(app, changed, secrets);
  const isNew = lines.length > 0 || secrets.length > 0;
  const isWrong = missing.length > 0 || mistakes.length > 0;

  if (operation) {
    return (
      <SectionCard title="Changes" id={changesId}>
        <OperationProgress operation={operation} />
      </SectionCard>
    );
  }
  return (
    <SectionCard title="Changes" id={changesId}>
      <div className="flex flex-col gap-4">
        {problem && (
          <div role="alert">
            <ProblemNote>{problem}</ProblemNote>
          </div>
        )}
        {missing.length > 0 && (
          <ProblemNote>{[...new Set(missing)].join(" ")}</ProblemNote>
        )}
        {mistakes.map((mistake) => (
          <ProblemNote
            key={`${mistake.file} ${mistake.line} ${mistake.text}`}
            title={[
              !review.isSingle && fileName(mistake.file),
              mistake.line && `Line ${mistake.line}`,
            ]
              .filter(Boolean)
              .join(", ")}
            action={
              mistake.line && (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => onGoToMistake(mistake)}
                >
                  Go to line
                </Button>
              )
            }
          >
            {mistake.text}
          </ProblemNote>
        ))}
        {!isNew && !isWrong && (
          <p className="text-muted-foreground">No changes yet</p>
        )}
        {lines.length > 0 && (
          <DiffView lines={lines} columns={["Before", "After"]} />
        )}
        {secrets.length > 0 && (
          <p>
            {secrets.length === 1 ? "New value" : "New values"} for{" "}
            {joinNames(secrets)}
          </p>
        )}
        {exposed.length > 0 && (
          <ProblemNote>
            Anyone with access to Git could read {joinNames(exposed)}.
          </ProblemNote>
        )}
        {left.length > 0 && (
          <ProblemNote>
            The files in {joinNames(left)} won't be moved to the new{" "}
            {left.length === 1 ? "folder" : "folders"}.
          </ProblemNote>
        )}
        {isNew &&
          accepted.map((update) => (
            <ProblemNote
              key={update.id}
              level={update.major ? "warning" : "info"}
              title="Saving also installs the new version"
            >
              <Versions update={update} />
            </ProblemNote>
          ))}
        {isNew && otherChanges && (
          <OtherChangesNote changes={otherChanges} className="" />
        )}
        {isNew && (
          // On the left, but read after the text that says what the button does.
          <div className="flex flex-col gap-x-4 gap-y-3 border-t pt-4 sm:flex-row-reverse sm:items-center">
            <p className="min-w-0 text-muted-foreground sm:grow">
              {blocked ??
                (isWrong
                  ? "Fix the problems above first."
                  : isCalm
                    ? `${app.name} ${app.state === "stopped" ? "stays stopped" : "keeps running"}.`
                    : app.state === "stopped"
                      ? `${app.name} is stopped. Saving starts it.`
                      : `Saving restarts ${app.name}.`)}
            </p>
            <Button
              disabled={blocked !== undefined || isWrong}
              focusableWhenDisabled
              onClick={onSave}
            >
              Save changes
            </Button>
          </div>
        )}
      </div>
    </SectionCard>
  );
}
