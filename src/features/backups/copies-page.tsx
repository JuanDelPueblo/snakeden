import { ArchiveIcon, ArchiveRestoreIcon } from "lucide-react";
import { useId, useState } from "react";
import type { Backup, Operation } from "@/core/types.ts";
import { send } from "@/web/api.ts";
import { confirm } from "@/web/components/confirm.tsx";
import { List, ListRow } from "@/web/components/list.tsx";
import { EmptyState, ProblemNote } from "@/web/components/notes.tsx";
import { OperationProgress } from "@/web/components/operation-progress.tsx";
import { PageHeader } from "@/web/components/page-header.tsx";
import { useResult } from "@/web/components/recent-changes.tsx";
import { Card, SectionCard } from "@/web/components/section-card.tsx";
import { ShowMore } from "@/web/components/show-more.tsx";
import { Spinner } from "@/web/components/spinner.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import { Switch } from "@/web/components/ui/switch.tsx";
import { formatBytes, formatDate } from "@/web/format.ts";
import { useDen, useRunningOperation } from "@/web/live.ts";
import { appPath, backupsPath, restorePath } from "@/web/paths.ts";
import { originOf, type Shown } from "./shown.ts";
import { useLoaded } from "@/web/use-loaded.ts";
import { targetName } from "./words.ts";

type Listed = {
  backups: Backup[];
  problems: { target: string; text: string }[];
};
type From = NonNullable<Operation["restores"]>;

/** Every copy of an app or a folder, in all places, newest first. */
export function CopiesPage({ shown }: { shown: Shown }) {
  const { machineId, item, name, kind, fromAppId } = shown;
  const machine = useDen("machines")?.find(({ id }) => id === machineId);
  const appId = `${machineId}/${item.slice("app:".length)}`;
  const { value, problem, again } = useLoaded<Listed>(
    `/api/backups/list?${new URLSearchParams({ machine: machineId, item })}`,
  );
  const running = useRunningOperation(kind === "app" ? appId : "");
  const result = useResult(kind === "app" ? appId : "");
  // A question of the machine stays until something else happens, also after a reload.
  const newest = useDen("operations")?.find(
    ({ target }) => kind === "app" && target.id === appId,
  );
  const operation = running ?? result ?? (newest?.asks ? newest : undefined);

  async function restore(from: From, accepts?: string) {
    await send("/api/backups/restore-app", { item, ...from, accepts });
  }

  return (
    <>
      <PageHeader
        title={`Backups of ${name}`}
        back={
          fromAppId
            ? { href: appPath(fromAppId), label: name }
            : { href: backupsPath, label: "Backups" }
        }
      />
      <div className="flex flex-col gap-4">
        {operation && (
          <SectionCard title={kind === "app" ? "Restore" : "Files"}>
            <OperationProgress operation={operation} />
            {operation.asks && operation.restores && (
              <Button
                className="mt-3"
                variant="outline"
                onClick={() => {
                  const { asks, restores } = operation;
                  if (!asks || !restores) return;
                  const { backup, target, version } = restores;
                  const copy = value?.backups.find(
                    (one) => one.id === backup && one.target === target,
                  );
                  const at = copy?.at ?? restores.at;
                  const source = at
                    ? formatDate(at)
                    : `backup ${backup.slice(0, 12)}`;
                  const replaces =
                    version === "then" ? "app version and data" : "app data";
                  confirm({
                    title: `Restore ${name} from an incomplete backup?`,
                    description: `${asks} The copy from ${source} on ${targetName(target)} will replace the ${replaces} on ${machine?.name ?? machineId}.`,
                    action: "Restore incomplete backup",
                    destructive: true,
                    run: () => restore(restores, asks),
                  });
                }}
              >
                <ArchiveRestoreIcon />
                Restore incomplete backup
              </Button>
            )}
          </SectionCard>
        )}
        {problem && (
          <ProblemNote
            title="Couldn't load the backups"
            action={
              <Button size="sm" variant="outline" onClick={again}>
                Try again
              </Button>
            }
          >
            {problem}
          </ProblemNote>
        )}
        {!value && !problem && (
          <Card>
            <p
              role="status"
              className="flex items-center gap-2 px-4 py-6 text-muted-foreground"
            >
              <Spinner />
              Looking for backups, which can take a minute
            </p>
          </Card>
        )}
        {value?.problems.map(({ target, text }) => (
          <ProblemNote
            key={target}
            title={`Couldn't look in ${targetName(target)}`}
          >
            {text}
          </ProblemNote>
        ))}
        {value && (
          <Card>
            {value.backups.length === 0 ? (
              <EmptyState icon={<ArchiveIcon />} title="No backups yet" />
            ) : (
              <ShowMore items={value.backups} limit={14} what="backups">
                {(some) => (
                  <List label={`Backups of ${name}`}>
                    {some.map((backup) => (
                      <Row
                        key={`${backup.target} ${backup.id}`}
                        backup={backup}
                        shown={shown}
                        disabled={running !== undefined}
                        restore={restore}
                      />
                    ))}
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

function Row({
  backup: { id, target, at, bytes, files, isIncomplete, isFromFuture },
  shown,
  disabled,
  restore,
}: {
  backup: Backup;
  shown: Shown;
  disabled: boolean;
  restore: (from: From) => Promise<void>;
}) {
  const { machineId, item, kind, name } = shown;
  const facts = [
    targetName(target),
    bytes !== undefined && formatBytes(bytes),
    files !== undefined &&
      `${files.toLocaleString("en")} ${files === 1 ? "file" : "files"}`,
  ];
  const inside = `${restorePath(machineId, item, { ...originOf(shown), target, backup: id, path: "" })}&${new URLSearchParams({ at })}`;

  function ask() {
    let version: From["version"] = "now";
    confirm({
      title: `Restore ${name} from ${formatDate(at)}?`,
      description:
        "Everything saved since then is gone from the app. You can come back to now under Earlier states.",
      details: (
        <OldVersion onChange={(isOld) => (version = isOld ? "then" : "now")} />
      ),
      action: "Restore app",
      destructive: true,
      run: () => restore({ target, backup: id, version, at }),
    });
  }

  return (
    <ListRow
      href={inside}
      title={formatDate(at)}
      detail={
        <>
          <span className="block">{facts.filter(Boolean).join(", ")}</span>
          {isIncomplete && (
            <span className="block font-medium text-warning">
              Some files are missing in it
            </span>
          )}
          {isFromFuture && (
            <span className="block font-medium text-warning">
              The date can't be right
            </span>
          )}
        </>
      }
      actions={
        kind === "app" && (
          <Button
            size="sm"
            variant="outline"
            disabled={disabled}
            focusableWhenDisabled
            aria-label={`Restore ${name} from ${formatDate(at)}`}
            onClick={ask}
          >
            <ArchiveRestoreIcon />
            Restore
          </Button>
        )
      }
    />
  );
}

function OldVersion({ onChange }: { onChange: (isOld: boolean) => void }) {
  const [isOld, setOld] = useState(false);
  const label = useId();
  const about = useId();
  return (
    <div className="flex items-start justify-between gap-4 py-1">
      <div className="min-w-0">
        <p id={label} className="font-medium">
          Also go back to its version from then
        </p>
        <p id={about} className="text-muted-foreground">
          Only needed if its current version can't read the old data.
        </p>
      </div>
      <Switch
        aria-labelledby={label}
        aria-describedby={about}
        checked={isOld}
        onCheckedChange={(next) => {
          setOld(next);
          onChange(next);
        }}
        className="mt-0.5"
      />
    </div>
  );
}
