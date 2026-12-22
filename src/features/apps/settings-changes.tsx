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
import { fileName, type Review } from "./review.ts";
import { OtherChangesNote } from "./updates.tsx";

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
  review: Review;
  /** A change of this app that runs now. */
  operation?: Operation;
  /** Why the last try failed. */
  problem?: string;
  /** Why nothing can be saved now, whatever it is. */
  blocked?: string;
  onSave: () => void;
  onGoToMistake: (mistake: Mistake) => void;
}) {
  const { changed, mistakes, missing, exposed, left } = review;
  const lines = useMemo(
    () =>
      changed.flatMap(({ path, before, after }) => [
        ...(review.isSingle ? [] : [{ kind: "file" as const, text: path }]),
        ...parseDiff(unifiedDiff(before, after)),
      ]),
    [changed, review.isSingle],
  );
  const { otherChanges } = app.settingsInGit ?? {};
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
        {lines.length === 0 ? (
          !isWrong && <p className="text-muted-foreground">No changes yet</p>
        ) : (
          <DiffView lines={lines} columns={["Now", "Afterwards"]} />
        )}
        {exposed.length > 0 && (
          <ProblemNote title={`${joinNames(exposed)} would be readable in Git`}>
            Everyone who can open the files there can read{" "}
            {exposed.length === 1 ? "it" : "them"}.
          </ProblemNote>
        )}
        {left.length > 0 && (
          <ProblemNote>
            What is in {joinNames(left)} stays there. {app.name} only sees the
            new {left.length === 1 ? "folder" : "folders"}.
          </ProblemNote>
        )}
        {lines.length > 0 && otherChanges && (
          <OtherChangesNote changes={otherChanges} className="" />
        )}
        {lines.length > 0 && (
          <div className="flex flex-wrap items-center justify-end gap-x-4 gap-y-3 border-t pt-4">
            <p className="min-w-0 grow basis-48 text-muted-foreground">
              {blocked ??
                (isWrong
                  ? "Correct this first."
                  : app.state === "stopped"
                    ? `${app.name} is stopped. Saving starts it.`
                    : `Saving restarts ${app.name}.`)}
            </p>
            <Button
              className="max-sm:grow"
              disabled={blocked !== undefined || isWrong}
              focusableWhenDisabled
              onClick={onSave}
            >
              Save and update app
            </Button>
          </div>
        )}
      </div>
    </SectionCard>
  );
}
