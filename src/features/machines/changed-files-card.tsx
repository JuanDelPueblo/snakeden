import {
  CircleCheckIcon,
  FileMinusIcon,
  FilePenIcon,
  FilePlusIcon,
} from "lucide-react";
import type { ReactNode } from "react";
import type { ChangedFile, Machine, MachineSystem } from "@/core/types.ts";
import { DiffView } from "@/web/components/diff-view.tsx";
import { ExpandableRow } from "@/web/components/expandable-row.tsx";
import { List, ListRow } from "@/web/components/list.tsx";
import { ProblemNote } from "@/web/components/notes.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { ShowMore } from "@/web/components/show-more.tsx";
import { Spinner } from "@/web/components/spinner.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import { parseDiff } from "@/web/diff.ts";
import { useLoaded } from "@/web/use-loaded.ts";
import { useMachineChange } from "./changes.ts";

const looks = {
  added: { icon: FilePlusIcon, text: "Added" },
  changed: { icon: FilePenIcon, text: "Changed" },
  removed: { icon: FileMinusIcon, text: "Removed" },
};

/** The files of the system that somebody has changed by hand, which nothing but the machine itself knows. */
export function ChangedFilesCard({
  machine,
  changed,
  seen,
}: {
  machine: Machine;
  changed: MachineSystem["changedFiles"];
  seen: ReactNode;
}) {
  const { isClosed } = useMachineChange(machine);
  if (!changed) return null;
  const { files, isCut } = changed;
  return (
    <SectionCard
      title="Changed on this machine"
      description={seen}
      padded={false}
    >
      {files.length === 0 && (
        <p className="flex items-start gap-1.5 px-4 pt-1 pb-4 text-muted-foreground">
          <CircleCheckIcon
            aria-hidden
            className="mt-0.5 size-4 shrink-0 text-primary"
          />
          Nobody has changed the system by hand.
        </p>
      )}
      {files.length > 0 && (
        <ShowMore items={files} limit={6} what="files">
          {(shown) => (
            <List>
              {shown.map((file) => (
                <Row
                  key={file.id}
                  machineId={machine.id}
                  file={file}
                  isClosed={isClosed}
                />
              ))}
            </List>
          )}
        </ShowMore>
      )}
      {isCut && (
        <p className="border-t px-4 py-3 text-muted-foreground">
          The machine has more changed files. Run{" "}
          <code className="font-mono text-[0.8125rem] text-foreground">
            snakeden changes
          </code>{" "}
          on the machine to see all of them.
        </p>
      )}
    </SectionCard>
  );
}

function Row({
  machineId,
  file: { id, path, kind, note, canShow },
  isClosed,
}: {
  machineId: string;
  file: ChangedFile;
  isClosed: boolean;
}) {
  const { icon: Icon, text } = looks[kind];
  const row = {
    icon: (
      <Icon aria-hidden className="size-5 shrink-0 text-muted-foreground" />
    ),
    title: path,
    detail: [text, note].filter(Boolean).join(". "),
  };
  if (!canShow || isClosed) return <ListRow {...row} />;
  return (
    <ExpandableRow {...row}>
      <div className="px-4 pb-4">
        <Difference
          path={`/api/machines/changed-file?${new URLSearchParams({ id: machineId, file: id })}`}
        />
      </div>
    </ExpandableRow>
  );
}

function Difference({ path }: { path: string }) {
  const { value, problem, again } = useLoaded<{ diff: string }>(path);
  if (problem) {
    return (
      <ProblemNote
        action={
          <Button size="sm" variant="outline" onClick={again}>
            Try again
          </Button>
        }
      >
        {problem}
      </ProblemNote>
    );
  }
  if (!value) {
    return (
      <p
        role="status"
        className="flex items-center gap-2 text-muted-foreground"
      >
        <Spinner />
        Asking the machine
      </p>
    );
  }
  const lines = parseDiff(value.diff);
  return lines.length > 0 ? (
    <DiffView lines={lines} />
  ) : (
    <p className="text-muted-foreground">Only its permissions are different.</p>
  );
}
