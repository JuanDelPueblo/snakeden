import { cn } from "cn";
import { ArchiveRestoreIcon } from "lucide-react";
import { Link } from "wouter";
import type { App } from "@/core/types.ts";
import { CopyState, withoutRuns } from "@/web/components/copy-state.tsx";
import { List, ListRow, RowTime } from "@/web/components/list.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { TextLink } from "@/web/components/text-link.tsx";
import { buttonVariants } from "@/web/components/ui/button.tsx";
import { useDen } from "@/web/live.ts";
import { addBackupPath, backupsPath, restorePath } from "@/web/paths.ts";
import { useOutdated } from "@/web/problems.ts";

/** Where the data of an app is copied to, and the way back from there. */
export function BackupsCard({ app }: { app: App }) {
  const own = useDen("backups")?.find(
    ({ machineId }) => machineId === app.machineId,
  );
  const found = own?.items.find(({ appId }) => appId === app.id);
  const isOutdated = useOutdated(app.machineId) !== undefined;
  if (!own || !found) return null;
  // What ran when the machine was last heard from may be over by now.
  const item = isOutdated ? withoutRuns(found) : found;
  const { copies, isLeftOut } = item;
  const hasCopy = copies.some(({ at }) => at);
  return (
    <SectionCard
      title="Backups"
      padded={false}
      action={
        hasCopy && (
          <Link
            href={restorePath(app.machineId, item.id, { from: "app" })}
            className={cn(buttonVariants({ size: "sm", variant: "outline" }))}
          >
            <ArchiveRestoreIcon />
            Restore data
          </Link>
        )
      }
    >
      {copies.length > 0 ? (
        <List>
          {copies.map((copy) => (
            <ListRow
              key={copy.target}
              title={copy.target}
              trailing={
                <RowTime>
                  <CopyState copy={copy} />
                </RowTime>
              }
            />
          ))}
        </List>
      ) : (
        <p className="pt-3 pb-4 text-muted-foreground">
          {isLeftOut ? (
            "Its settings leave it out of the backups."
          ) : own.targets.length === 0 ? (
            <>
              Its data isn't backed up.{" "}
              <TextLink href={addBackupPath(app.machineId)}>
                Set up backups
              </TextLink>
            </>
          ) : (
            <>
              Its data isn't backed up.{" "}
              <TextLink href={backupsPath}>Look at the backups</TextLink>
            </>
          )}
        </p>
      )}
    </SectionCard>
  );
}
