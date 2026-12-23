import { useSearchParams } from "wouter";
import { useDen } from "@/web/live.ts";
import { NotFoundScreen } from "@/web/not-found.tsx";
import { backupsPath } from "@/web/paths.ts";
import { BrowsePage } from "./browse-page.tsx";
import { CopiesPage } from "./copies-page.tsx";
import type { Shown } from "./shown.ts";

/** The copies of one item, and what is in each of them. All of that is in the address, so Back works. */
export default function RestoreScreen() {
  const [search] = useSearchParams();
  const all = useDen("backups");
  const apps = useDen("apps");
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
  // Without its page, the way back leads to the backups.
  const appId = item?.appId;
  const isFromApp =
    search.get("from") === "app" &&
    (!apps || apps.some(({ id }) => id === appId));
  // Of something that isn't on the machine anymore, only the backups know.
  const shown: Shown = {
    ...{ machineId, item: id, kind: kind as "app" | "folder" },
    name: item?.name ?? rest.join(":"),
    ...{ appId, fromAppId: isFromApp ? appId : undefined },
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
