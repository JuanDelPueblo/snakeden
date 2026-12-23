/** What the pages about the copies of one item are about. */
export type Shown = {
  machineId: string;
  /** The id of the `BackupItem`. */
  item: string;
  kind: "app" | "folder";
  name: string;
  appId?: string;
  /** Set when the person has come from the page of the app. */
  fromAppId?: string;
};

/** Goes into every address below, so that the way back is still known there. */
export const originOf = ({ fromAppId }: Shown) =>
  fromAppId ? { from: "app" as const } : {};
