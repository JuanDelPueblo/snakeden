import { cn } from "cn";
import { ArchiveRestoreIcon } from "lucide-react";
import { Link } from "wouter";
import type { App } from "@/core/types.ts";
import { List, ListRow, RowTime } from "@/web/components/list.tsx";
import { RelativeTime } from "@/web/components/relative-time.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { TextLink } from "@/web/components/text-link.tsx";
import { buttonVariants } from "@/web/components/ui/button.tsx";
import { useDen } from "@/web/live.ts";
import { addBackupPath, backupsPath, restorePath } from "@/web/paths.ts";

/** Where the data of an app is copied to, and the way back from there. */
export function BackupsCard({ app }: { app: App }) {
  const own = useDen("backups")?.find(
    ({ machineId }) => machineId === app.machineId,
  );
  const item = own?.items.find(({ appId }) => appId === app.id);
  if (!own || !item) return null;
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
          {copies.map(({ target, at }) => (
            <ListRow
              key={target}
              title={target}
              trailing={
                <RowTime>
                  {at ? <RelativeTime at={at} /> : "No backup yet"}
                </RowTime>
              }
            />
          ))}
        </List>
      ) : (
        <p className="px-4 pt-1 pb-4 text-muted-foreground">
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
