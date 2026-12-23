import { useSearchParams } from "wouter";
import { useDen } from "@/web/live.ts";
import { NotFoundScreen } from "@/web/not-found.tsx";
import { backupsPath } from "@/web/paths.ts";
import { BrowsePage } from "./browse-page.tsx";
import { CopiesPage } from "./copies-page.tsx";

/** The copies of one item, and what is in each of them. All of that is in the address, so Back works. */
export default function RestoreScreen() {
  const [search] = useSearchParams();
  const all = useDen("backups");
  const machineId = search.get("machine") ?? "";
  const id = search.get("item") ?? "";
  const [kind = "", ...rest] = id.split(":");
  const backups = all?.find((one) => one.machineId === machineId);
  if ((all && !backups) || !["app", "folder"].includes(kind) || !rest.length) {
    return (
      <NotFoundScreen
        title="Backups not found"
        back={{ href: backupsPath, label: "Go to Backups" }}
      />
    );
  }
  const item = backups?.items.find((one) => one.id === id);
  // Of something that isn't on the machine anymore, only the backups know.
  const shown = {
    ...{ machineId, item: id, kind: kind as "app" | "folder" },
    name: item?.name ?? rest.join(":"),
    appId: item?.appId,
  };
  const [target, backup] = [search.get("target"), search.get("backup")];
  return target && backup ? (
    <BrowsePage
      key={`${backup} ${search.get("path")}`}
      shown={shown}
      target={target}
      backup={backup}
      path={search.get("path") ?? ""}
      at={search.get("at") ?? undefined}
    />
  ) : (
    <CopiesPage key={id} shown={shown} />
  );
}

export type Shown = {
  machineId: string;
  /** The id of the `BackupItem`. */
  item: string;
  kind: "app" | "folder";
  name: string;
  appId?: string;
};
