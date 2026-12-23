import { CircleCheckIcon, FolderIcon, PlusIcon } from "lucide-react";
import { Link } from "wouter";
import type { Machine, Share } from "@/core/types.ts";
import { List, ListRow } from "@/web/components/list.tsx";
import { EmptyState, LevelIcon } from "@/web/components/notes.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { ShowMore } from "@/web/components/show-more.tsx";
import { buttonVariants } from "@/web/components/ui/button.tsx";
import { addSharePath, changeSharePath } from "@/web/paths.ts";
import { useOutdated } from "@/web/problems.ts";
import { shareKind, shareName, whoCanOpen } from "./words.ts";

/** The folders that a machine shares with others, and whether they can be used now. */
export function SharesCard({
  shares,
  machine: { id, canChange },
  machineName,
}: {
  shares: Share[];
  machine: Machine;
  /** Its name, when there are several. */
  machineName?: string;
}) {
  // What it said last may be old, and it wouldn't hear about a change.
  const isOpen = useOutdated(id) === undefined && canChange;
  // The ones that need a hand must not hide behind "Show all".
  const sorted = shares.toSorted(
    (a, b) => Number(!a.problem) - Number(!b.problem),
  );
  return (
    <SectionCard
      title="Shares"
      description={machineName}
      padded={false}
      action={
        isOpen &&
        shares.length > 0 && (
          <Link
            href={addSharePath(id)}
            className={buttonVariants({ size: "sm", variant: "outline" })}
          >
            <PlusIcon />
            Share a folder
          </Link>
        )
      }
    >
      {shares.length === 0 && (
        <EmptyState
          icon={<FolderIcon />}
          title="No shares"
          action={
            isOpen && (
              <Link href={addSharePath(id)} className={buttonVariants()}>
                <PlusIcon />
                Share a folder
              </Link>
            )
          }
        />
      )}
      <ShowMore items={sorted} limit={8} what="shares">
        {(shown) => (
          <List>
            {shown.map((share) => (
              <ListRow
                key={share.id}
                href={isOpen ? changeSharePath(share.id) : undefined}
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
            ))}
          </List>
        )}
      </ShowMore>
    </SectionCard>
  );
}

const OnOff = ({ isOn }: { isOn: boolean }) => (
  <span className="inline-flex items-center gap-1.5">
    {isOn ? (
      <CircleCheckIcon aria-hidden className="size-4 shrink-0 text-primary" />
    ) : (
      <LevelIcon level="warning" />
    )}
    <span className={isOn ? "text-muted-foreground" : "font-medium"}>
      {isOn ? "On" : "Off"}
    </span>
  </span>
);
