import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { settingsFile } from "../../config/app.ts";
import { readAppSettings } from "../../config/app-settings.ts";
import type { Backup, BackupTarget } from "../../config/backup.ts";
import { readMachine } from "../../config/machine.ts";
import type { Layout } from "../apps/layout.ts";
import type { AppStates } from "../apps/state.ts";
import type { VmCopy } from "./vm-copies.ts";
import { errorText } from "./runs.ts";
import { BackupProblem, type Item } from "./types.ts";

export type Settings = {
  targets: BackupTarget[];
  folders: Backup["folders"];
  vms: (VmCopy & { schedule: string })[];
  /** What is wrong in machine.toml. Whatever it's about has no backup. */
  problem?: string;
};

/** Takes what is about backups out of machine.toml. */
export function readSettings(machineToml: string): Settings {
  const mistakes: string[] = [];
  const { backup, vms } = readMachine(machineToml, (text) => {
    mistakes.push(text);
  });
  const { targets = [], folders = [] } = backup ?? {};
  const own = mistakes.filter((text) => /backup|valid TOML/i.test(text));
  return {
    targets,
    folders,
    vms: (backup?.vms ?? []).flatMap((one) => {
      const vm = vms.find(({ name }) => name === one.name);
      return vm && !vm.disk.startsWith("/") ? [{ ...one, disk: vm.disk }] : [];
    }),
    ...(own.length > 0 && {
      problem: `machine.toml has a mistake, so some backups may be missing: ${own.join(" ")}`,
    }),
  };
}

export function requireTarget({ targets }: Settings, name: string) {
  const target = targets.find((one) => one.name === name);
  if (target) return target;
  throw new BackupProblem(`machine.toml has no backup target "${name}".`);
}

export type SavedApp = {
  app: string;
  name: string;
  isLeftOut: boolean;
  /** Why it can't be saved. A backup of it is still tried, and says so. */
  problem?: string;
};

/** The apps of this machine, also those whose state or data is damaged. */
export function appsOf(states: AppStates, layout: Layout): SavedApp[] {
  return states.names().flatMap((app): SavedApp[] => {
    const { data, folder } = layout.app(app);
    const file = join(folder, settingsFile);
    const isLeftOut =
      existsSync(file) &&
      !readAppSettings(readFileSync(file, "utf8"), () => {}).backup;
    try {
      const { deployed } = states.read(app);
      if (!deployed) return [];
      const { name } = deployed.about;
      const problem = `Its data isn't in ${data}.`;
      return [{ app, name, isLeftOut, ...(!existsSync(data) && { problem }) }];
    } catch (error) {
      return [{ app, name: app, isLeftOut, problem: errorText(error) }];
    }
  });
}

/** What goes to a target. */
export const itemsFor = (
  target: BackupTarget,
  { folders }: Settings,
  apps: SavedApp[],
): Item[] => [
  ...apps
    .filter(
      ({ app, isLeftOut }) =>
        !isLeftOut && (target.apps?.includes(app) ?? true),
    )
    .map(({ app }): Item => ({ kind: "app", app })),
  ...folders
    .filter(({ to }) => to.includes(target.name))
    .map(({ path }): Item => ({ kind: "folder", path })),
  { kind: "machine" },
];
