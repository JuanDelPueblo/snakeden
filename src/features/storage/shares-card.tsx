import { CircleCheckIcon, FolderIcon } from "lucide-react";
import type { Share } from "@/core/types.ts";
import { List, ListRow } from "@/web/components/list.tsx";
import { LevelIcon } from "@/web/components/notes.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { ShowMore } from "@/web/components/show-more.tsx";
import { shareName, whoCanOpen } from "./words.ts";

/** The folders that a machine shares with others, and whether they can be used now. */
export function SharesCard({
  shares,
  machine,
}: {
  shares: Share[];
  /** Its name, when there are several. */
  machine?: string;
}) {
  // The ones that need a hand must not hide behind "Show all".
  const sorted = shares.toSorted(
    (a, b) => Number(!a.problem) - Number(!b.problem),
  );
  return (
    <SectionCard title="Shares" description={machine} padded={false}>
      <ShowMore items={sorted} limit={8} what="shares">
        {(shown) => (
          <List>
            {shown.map((share) => (
              <ListRow
                key={share.id}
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
                    <span className="block">{whoCanOpen(share)}</span>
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
