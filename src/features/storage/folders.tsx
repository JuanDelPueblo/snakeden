import {
  CircleCheckIcon,
  FolderIcon,
  HistoryIcon,
  PlusIcon,
} from "lucide-react";
import { Link } from "wouter";
import type { Machine, Share, SnapshotSchedule } from "@/core/types.ts";
import { List, ListRow, RowTime } from "@/web/components/list.tsx";
import { LevelIcon } from "@/web/components/notes.tsx";
import { RelativeTime, useNow } from "@/web/components/relative-time.tsx";
import { ShowMore } from "@/web/components/show-more.tsx";
import { buttonVariants } from "@/web/components/ui/button.tsx";
import { formatSchedule, formatUpcoming } from "@/web/format.ts";
import {
  addSharePath,
  changeSharePath,
  shareAnchor,
  snapshotAnchor,
  snapshotsAnchor,
} from "@/web/paths.ts";
import { useOutdated } from "@/web/problems.ts";
import { type Folders, hasFolders } from "./grouping.ts";
import { shareKind, shareName, whoCanOpen } from "./words.ts";

export function AddShare({ machine }: { machine: Machine }) {
  return (
    <Link
      href={addSharePath(machine.id)}
      className={buttonVariants({
        variant: "outline",
        className: "max-sm:pointer-coarse:mt-1",
      })}
    >
      <PlusIcon />
      Share a folder
    </Link>
  );
}

type Place = { id: string; visit: number };

/** Each location can have shares, schedules or both. A deep link expands only the list it targets. */
export function FolderDetails({
  machine,
  folders,
  parent,
  name,
  place,
  nested,
}: {
  machine: Machine;
  folders: Folders;
  parent: string;
  name: string;
  place: Place;
  nested?: boolean;
}) {
  const canEdit = useOutdated(machine.id) === undefined && machine.canChange;
  if (!hasFolders(folders)) return null;
  const { shares, snapshots } = folders;
  const Heading = nested ? "h4" : "h3";
  const heading = nested
    ? "mb-1.5 text-base font-semibold [overflow-wrap:anywhere]"
    : "border-b pb-2 text-base font-semibold [overflow-wrap:anywhere]";
  const showShares =
    shares.findIndex((one) => shareAnchor(one.id) === place.id) >= 8;
  const showSnapshots =
    snapshots.findIndex((one) => snapshotAnchor(one.id) === place.id) >= 8;
  return (
    <div className="@container">
      <div className="grid items-start gap-x-10 gap-y-5 @3xl:grid-cols-2">
        {shares.length > 0 && (
          <section aria-label={`Shares on ${name}`} className="min-w-0">
            <Heading className={heading}>Shares on {name}</Heading>
            <ShowMore
              key={showShares ? place.visit : ""}
              items={shares}
              limit={8}
              startsOpen={showShares}
              what="shares"
            >
              {(shown) => (
                <List>
                  {shown.map((one) => (
                    <ShareRow key={one.id} share={one} canEdit={!!canEdit} />
                  ))}
                </List>
              )}
            </ShowMore>
          </section>
        )}
        {snapshots.length > 0 && (
          <section
            aria-label={`Snapshots on ${name}`}
            id={snapshotsAnchor(parent)}
            className="min-w-0"
          >
            <Heading className={heading}>Snapshots on {name}</Heading>
            <ShowMore
              key={showSnapshots ? place.visit : ""}
              items={snapshots}
              limit={8}
              startsOpen={showSnapshots}
              what="folders"
            >
              {(shown) => (
                <List>
                  {shown.map((one) => (
                    <SnapshotRow key={one.id} schedule={one} />
                  ))}
                </List>
              )}
            </ShowMore>
          </section>
        )}
      </div>
    </div>
  );
}

function ShareRow({ share, canEdit }: { share: Share; canEdit: boolean }) {
  return (
    <ListRow
      id={shareAnchor(share.id)}
      href={canEdit ? changeSharePath(share.id) : undefined}
      icon={
        <FolderIcon
          aria-hidden
          className="size-5 shrink-0 text-muted-foreground"
        />
      }
      title={shareName(share)}
      detail={
        <>
          <span className="block">{share.path}</span>
          <span className="block">
            {shareKind(share)}. {whoCanOpen(share)}
          </span>
          {share.problem && (
            <span className="block font-medium text-warning">
              {share.problem}
            </span>
          )}
        </>
      }
      trailing={<OnOff isOn={!share.problem} />}
    />
  );
}

export const OnOff = ({ isOn }: { isOn: boolean }) => (
  <span className="inline-flex items-center gap-1.5">
    {isOn ? (
      <CircleCheckIcon aria-hidden className="size-4 shrink-0 text-primary" />
    ) : (
      <LevelIcon level="warning" />
    )}
    <span
      className={isOn ? "text-muted-foreground" : "font-medium text-warning"}
    >
      {isOn ? "On" : "Off"}
    </span>
  </span>
);

function SnapshotRow({
  schedule: { id, folder, schedule, keep, lastAt, nextAt, problem },
}: {
  schedule: SnapshotSchedule;
}) {
  const now = useNow();
  return (
    <ListRow
      id={snapshotAnchor(id)}
      icon={
        <HistoryIcon
          aria-hidden
          className="size-5 shrink-0 text-muted-foreground"
        />
      }
      title={folder}
      detail={
        <>
          <span className="block">
            {formatSchedule(schedule, nextAt)}. Keep the last {keep}.
          </span>
          {problem && (
            <span className="block font-medium text-warning">{problem}</span>
          )}
        </>
      }
      trailing={
        <RowTime className="basis-full @md:basis-auto @md:text-right">
          <span className="block">
            {lastAt ? (
              <>
                Saved <RelativeTime at={lastAt} />
              </>
            ) : (
              "Not saved yet"
            )}
          </span>
          {nextAt && (
            <span className="block">
              Next {formatUpcoming(Date.parse(nextAt), now)}
            </span>
          )}
        </RowTime>
      }
    />
  );
}
