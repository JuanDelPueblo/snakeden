import type { MachinePart, Operation } from "@/core/types.ts";

/** Addresses inside the app. Ids look like "home-server/jellyfin". */
const encode = (id: string) => id.split("/").map(encodeURIComponent).join("/");

export const appPath = (id: string) => `/apps/${encode(id)}`;
export const appSettingsPath = (id: string) => `${appPath(id)}/settings`;
export const vmPath = (id: string) => `/vms/${encode(id)}`;
export const vmSettingsPath = (id: string) => `${vmPath(id)}/settings`;
export const vmConsolePath = (id: string) => `${vmPath(id)}/console`;
export const addVmPath = "/vms/add";
export const addSharePath = (machine: string) =>
  `/storage/shares/add?${new URLSearchParams({ machine })}`;
export const changeSharePath = (share: string) =>
  `/storage/shares/change?${new URLSearchParams({ share })}`;
/** The apps that can be installed, or the form for one of them. */
export const installPath = (template = "") =>
  template ? `/install/${encode(template)}` : "/install";
export const automationsPath = "/automations";
export const addAutomationPath = (app?: string) =>
  `${automationsPath}/add${app === undefined ? "" : `?${new URLSearchParams({ app })}`}`;
export const changeAutomationPath = (automation: string) =>
  `${automationsPath}/change?${new URLSearchParams({ automation })}`;
export const backupsPath = "/storage/backups";
export const backupSelectionPath = (machine: string) =>
  `${backupsPath}/select?${new URLSearchParams({ machine })}`;
export const vmCopiesPath = (id: string, from?: "vm") =>
  `${backupsPath}/vm?${new URLSearchParams({ id, ...(from && { from }) })}`;
/** One place that copies go to, on the page of the backups. `id` is that of a `BackupTarget`. */
export const backupTargetPath = (id: string) =>
  `${backupsPath}#${encodeURIComponent(id)}`;
export const addBackupPath = (machineId: string) =>
  `${backupsPath}/add?${new URLSearchParams({ machine: machineId })}`;
/**
 * The copies of one item, such as "app:wiki", or what is in a folder of one of them. With `from`, the way
 * back leads to the page of the app. It's in the address, so that it's still known after a reload.
 */
export const restorePath = (
  machineId: string,
  item: string,
  inside?: { from?: "app" } & Partial<
    Record<"target" | "backup" | "path", string>
  >,
) =>
  `${backupsPath}/restore?${new URLSearchParams({ machine: machineId, item, ...inside })}`;
export const configPath = "/config";
/** The page of a machine, or one of its other tabs. */
export const machinePath = (id: string, view?: MachineView) =>
  `/machines/${encode(id)}${view ? `/${view}` : ""}`;
export type MachineView = "storage" | "system";
/** One card on the page of a machine, in the tab that it's in. */
export const machinePartPath = (id: string, part: MachinePart) =>
  `${machinePath(id, part === "in-use" ? undefined : "system")}#${part}`;
export const storagePath = (machine: string, place: string) =>
  `${machinePath(machine, "storage")}#${encode(place)}`;
/** Pool IDs already include their machine and are also the anchors of old links. */
export const poolPath = (id: string) => storagePath(id.split("/")[0]!, id);
export const shareAnchor = (id: string) => `share ${id}`;
export const snapshotAnchor = (id: string) => `snapshot ${id}`;
export const snapshotsAnchor = (parent: string) => `snapshots ${parent}`;
export const fileSystemAnchor = (path: string) => `file system ${path}`;
export const diskPath = (id: string, disk: string) =>
  `${machinePath(id, "storage")}#${encodeURIComponent(diskAnchor(disk))}`;
export const diskAnchor = (disk: string) => `disk ${disk}`;
export const addMachinePath = "/machines/add";
/** Where a machine from the list learns to say more about itself. */
export const machineSetupPath = (id: string) =>
  `${addMachinePath}?${new URLSearchParams({ machine: id })}`;

/** `id` is that of a `ListedConnection`, such as "machine/home-server". */
export const connectionPath = (id: string) =>
  `/settings/connections/${encode(id)}`;

export function targetPath({ kind, id }: Operation["target"]): string {
  switch (kind) {
    case "app":
      return appPath(id);
    case "vm":
      return vmPath(id);
    case "automation":
      return automationsPath;
    case "config":
      return configPath;
    case "machine":
      // Its changes are shown there: a restart, an update, and that it goes away.
      return machinePath(id, "system");
    case "backup":
      if (id.endsWith("/settings/selection"))
        return backupSelectionPath(id.slice(0, -"/settings/selection".length));
      return backupTargetPath(id.replace(/\/files$/, ""));
  }
}
