import { cn } from "cn";
import {
  FolderIcon,
  MonitorIcon,
  ServerCogIcon,
  TriangleAlertIcon,
} from "lucide-react";
import type { BackupItem } from "@/core/types.ts";
import { AppIcon } from "@/web/components/app-icon.tsx";
import { CopyState, withoutRuns } from "@/web/components/copy-state.tsx";
import { List, ListRow } from "@/web/components/list.tsx";
import { EmptyState } from "@/web/components/notes.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { ShowMore } from "@/web/components/show-more.tsx";
import { formatBytes } from "@/web/format.ts";
import { useIsHome } from "@/web/dens.ts";
import { useDen } from "@/web/live.ts";
import { restorePath, vmCopiesPath, vmPath } from "@/web/paths.ts";
import { isUnprotected } from "./words.ts";

/** Everything that could be lost, and where its copies are. */
export function ItemsCard({
  machineId,
  whose,
  items,
  isOutdated,
}: {
  machineId: string;
  /** The machine, when there are several. */
  whose?: string;
  items: BackupItem[];
  /** What ran when it was last heard from may be over by now. */
  isOutdated: boolean;
}) {
  // What has no copy comes first, and what needs none last.
  const rank = (item: BackupItem) =>
    isUnprotected(item) ? 0 : item.isLeftOut ? 2 : 1;
  const sorted = items.toSorted(
    (a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name),
  );
  const targets = [
    ...new Set(items.flatMap(({ copies }) => copies.map((one) => one.target))),
  ];
  // More than that would leave no room for the names.
  const hasColumns = targets.length > 0 && targets.length <= 3;
  return (
    <SectionCard
      title="Apps and data"
      whose={whose}
      level={whose ? 3 : 2}
      padded={false}
    >
      {items.length === 0 && <EmptyState title="Nothing to back up yet" />}
      {hasColumns && (
        <div
          aria-hidden
          className="hidden items-center gap-4 border-b border-border/70 pt-3 pr-7 pb-2 text-compact text-muted-foreground @3xl:flex"
        >
          <span className="grow" />
          {targets.map((target) => (
            <span key={target} className="w-32 truncate">
              {target}
            </span>
          ))}
          <span className="text-left @3xl:w-16 @3xl:text-right">Size</span>
        </div>
      )}
      <ShowMore items={sorted} limit={12} what="entries">
        {(shown) => (
          <List>
            {shown.map((item) => (
              <Row
                key={item.id}
                machineId={machineId}
                item={isOutdated ? withoutRuns(item) : item}
                columns={hasColumns ? targets : []}
              />
            ))}
          </List>
        )}
      </ShowMore>
    </SectionCard>
  );
}

function Row({
  machineId,
  item,
  columns,
}: {
  machineId: string;
  item: BackupItem;
  /** The targets that have a column of their own, where there is room. */
  columns: string[];
}) {
  const { id, kind, name, copies, isLeftOut, problem, note } = item;
  const app = useDen("apps")?.find((one) => one.id === item.appId);
  const hasCopy = copies.some(({ at }) => at);
  const isRunning = copies.some(({ run }) => run);
  const places = useDen("backups")?.find(
    (one) => one.machineId === machineId,
  )?.targets;
  const needsDisk =
    copies.length === 1 &&
    places?.some(
      (place) =>
        place.name === copies[0]!.target && place.disk?.isThere === false,
    );
  const missing = needsDisk
    ? `Plug in ${copies[0]!.target}`
    : kind === "vm" && !problem
      ? "No backup run recorded"
      : "No backup";
  const size = Math.max(0, ...copies.map(({ bytes = 0 }) => bytes));
  const isHome = useIsHome();
  const canRestore = (kind === "app" || kind === "folder") && copies.length > 0;
  const vm = useDen("vms")?.find(
    (one) => kind === "vm" && one.id === `${machineId}/${name}`,
  );
  const vmId = `${machineId}/${name}`;
  const href = canRestore
    ? restorePath(machineId, id)
    : kind === "vm" && !isHome
      ? vmCopiesPath(vmId)
      : vm && vmPath(vm.id);
  const Icon = { folder: FolderIcon, vm: MonitorIcon, machine: ServerCogIcon };
  const Other = kind === "app" ? undefined : Icon[kind];
  return (
    <ListRow
      href={href}
      icon={
        Other ? (
          <span className="grid size-9 shrink-0 place-items-center text-muted-foreground">
            <Other aria-hidden className="size-5" />
          </span>
        ) : (
          <AppIcon name={name} src={app?.icon} />
        )
      }
      title={vm?.name ?? name}
      detail={
        <>
          {(hasCopy || isRunning) &&
            copies.map((copy) => (
              <span
                key={copy.target}
                className={cn("block", columns.length > 0 && "@3xl:hidden")}
              >
                {copy.target}: <CopyState copy={copy} />
              </span>
            ))}
          {note && <span className="block">{note}</span>}
          {problem && (
            <span className="block font-medium text-warning">{problem}</span>
          )}
        </>
      }
      trailing={
        <div className="flex items-center gap-4 text-muted-foreground">
          {isLeftOut ? (
            "Left out"
          ) : !hasCopy && !isRunning ? (
            <span className="inline-flex min-w-0 items-center gap-1.5 font-medium text-warning [overflow-wrap:anywhere]">
              <TriangleAlertIcon aria-hidden className="size-4 shrink-0" />
              {missing}
            </span>
          ) : (
            columns.map((target) => {
              const copy = copies.find((one) => one.target === target);
              return (
                <span key={target} className="hidden w-32 @3xl:block">
                  <span className="sr-only">{target}: </span>
                  {copy ? <CopyState copy={copy} isStacked /> : "Not included"}
                </span>
              );
            })
          )}
          {size > 0 ? (
            <span className="text-left @3xl:w-16 @3xl:text-right">
              {formatBytes(size)}
            </span>
          ) : (
            <span
              aria-hidden
              className="hidden text-muted-foreground/60 @3xl:inline @3xl:w-16 @3xl:text-right"
            >
              —
            </span>
          )}
          {/* The others end with an arrow. */}
          {!href && <span className="hidden w-3 @3xl:block" />}
        </div>
      }
    />
  );
}
