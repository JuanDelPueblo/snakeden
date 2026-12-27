import {
  ArchiveRestoreIcon,
  FileIcon,
  FolderIcon,
  FolderOpenIcon,
} from "lucide-react";
import { upperFirst } from "@/core/change-words.ts";
import type { BackupEntry } from "@/core/types.ts";
import { send } from "@/web/api.ts";
import { confirm } from "@/web/components/confirm.tsx";
import { List, ListRow } from "@/web/components/list.tsx";
import { EmptyState, ProblemNote } from "@/web/components/notes.tsx";
import { OperationProgress } from "@/web/components/operation-progress.tsx";
import { PageHeader } from "@/web/components/page-header.tsx";
import { useResult } from "@/web/components/recent-changes.tsx";
import { Card, SectionCard } from "@/web/components/section-card.tsx";
import { ShowMore } from "@/web/components/show-more.tsx";
import { ListSkeleton } from "@/web/components/skeletons.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import { formatBytes, formatDate, formatRecoveryTime } from "@/web/format.ts";
import { useDen, useRunningOperation } from "@/web/live.ts";
import { restorePath } from "@/web/paths.ts";
import { originOf, type Shown } from "./shown.ts";
import { useLoaded } from "@/web/use-loaded.ts";
import { targetName } from "./words.ts";

/** What is in one folder of a backup. Each file and folder can be restored by itself. */
export function BrowsePage({
  shown,
  target,
  backup,
  path,
  at,
}: {
  shown: Shown;
  target: string;
  backup: string;
  path: string;
  at?: string;
}) {
  const { machineId, item, name } = shown;
  const machine =
    useDen("machines")?.find(({ id }) => id === machineId)?.name ?? machineId;
  const source =
    at && Number.isFinite(Date.parse(at))
      ? formatRecoveryTime(at)
      : `backup ${backup.slice(0, 12)}`;
  const { value, problem, again } = useLoaded<{
    entries: BackupEntry[];
    isCut?: boolean;
  }>(`/api/backups/browse?${new URLSearchParams({ target, backup, path })}`);
  const running = useRunningOperation(`${target}/files`);
  const operation = useResult(`${target}/files`) ?? running;
  const parts = path ? path.split("/") : [];
  const origin = originOf(shown);
  const placeOf = (path: string) =>
    `${restorePath(machineId, item, { ...origin, target, backup, path })}${at ? `&${new URLSearchParams({ at })}` : ""}`;
  const back =
    parts.length === 0
      ? {
          href: restorePath(machineId, item, origin),
          label: `Backups of ${name}`,
        }
      : {
          href: placeOf(parts.slice(0, -1).join("/")),
          label: parts.at(-2) ?? name,
        };
  const sorted = value?.entries.toSorted(
    (a, b) =>
      Number(b.kind === "folder") - Number(a.kind === "folder") ||
      a.name.localeCompare(b.name, "en", { numeric: true }),
  );

  function ask(
    { name, kind }: Pick<BackupEntry, "name" | "kind">,
    path: string,
  ) {
    confirm({
      title: `Restore ${name}?`,
      description: `SnakeDen saves a copy from ${targetName(target)} (${source}) under another name next to the original on ${machine}.`,
      action: kind === "folder" ? "Restore folder" : "Restore file",
      run: () => send("/api/backups/restore-files", { target, backup, path }),
    });
  }

  return (
    <>
      <PageHeader
        title={parts.at(-1) ?? name}
        description={[machine, targetName(target), source]
          .filter(Boolean)
          .join(", ")}
        back={back}
        actions={
          parts.length > 0 && (
            <Button
              variant="outline"
              disabled={running !== undefined}
              focusableWhenDisabled
              onClick={() => ask({ name: parts.at(-1)!, kind: "folder" }, path)}
            >
              <ArchiveRestoreIcon />
              Restore folder
            </Button>
          )
        }
      />
      <div className="flex flex-col gap-4">
        {operation && (
          <SectionCard variant="panel" title={targetName(target)}>
            <OperationProgress operation={operation} />
          </SectionCard>
        )}
        {problem && (
          <ProblemNote
            title="Couldn't open this backup"
            action={
              <Button size="sm" variant="outline" onClick={again}>
                Try again
              </Button>
            }
          >
            {problem}
          </ProblemNote>
        )}
        {value?.isCut && (
          <ProblemNote level="info">
            Not everything in this folder fits here. To get all of it, restore
            the whole folder.
          </ProblemNote>
        )}
        {!problem && (
          <Card>
            {!sorted && <ListSkeleton />}
            {sorted?.length === 0 && (
              <EmptyState
                icon={<FolderOpenIcon />}
                title="This folder is empty"
              />
            )}
            {sorted && sorted.length > 0 && (
              <ShowMore items={sorted} limit={100} what="entries">
                {(some) => (
                  <List label={parts.at(-1) ?? name}>
                    {some.map((entry) => {
                      const inside = [...parts, entry.name].join("/");
                      return (
                        <Entry
                          key={entry.name}
                          entry={entry}
                          href={
                            entry.kind === "folder"
                              ? placeOf(inside)
                              : undefined
                          }
                          disabled={running !== undefined}
                          onRestore={() => ask(entry, inside)}
                        />
                      );
                    })}
                  </List>
                )}
              </ShowMore>
            )}
          </Card>
        )}
      </div>
    </>
  );
}

function Entry({
  entry: { name, kind, bytes, changedAt },
  href,
  disabled,
  onRestore,
}: {
  entry: BackupEntry;
  href?: string;
  disabled: boolean;
  onRestore: () => void;
}) {
  const Icon = kind === "folder" ? FolderIcon : FileIcon;
  const facts = [
    kind === "file" && bytes !== undefined && formatBytes(bytes),
    changedAt && `changed ${formatDate(changedAt)}`,
  ];
  const detail = upperFirst(facts.filter(Boolean).join(", "));
  return (
    <ListRow
      href={href}
      icon={
        <Icon aria-hidden className="size-5 shrink-0 text-muted-foreground" />
      }
      title={name}
      detail={detail || undefined}
      actions={
        kind !== "other" && (
          <Button
            size="sm"
            variant="ghost"
            disabled={disabled}
            focusableWhenDisabled
            aria-label={`Restore ${name}`}
            onClick={onRestore}
          >
            <ArchiveRestoreIcon />
            Restore
          </Button>
        )
      }
    />
  );
}
