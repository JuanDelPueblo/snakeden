import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { settingsFile } from "../../config/app.ts";
import { readAppSettings } from "../../config/app-settings.ts";
import type { Backup, BackupTarget } from "../../config/backup.ts";
import { readMachine } from "../../config/machine.ts";
import type { Layout } from "../apps/layout.ts";
import type { AppStates } from "../apps/state.ts";
import type { VmCopy } from "./vm-copies.ts";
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

/** The apps with data on this machine. */
export function appsWithData(
  states: AppStates,
  layout: Layout,
): { app: string; name: string; isLeftOut: boolean }[] {
  return states.names().flatMap((app) => {
    let deployed;
    try {
      ({ deployed } = states.read(app));
    } catch (error) {
      // One damaged app must not keep the others from having a backup.
      console.error(`Couldn't read the state of ${app}:`, error);
      return [];
    }
    const { data, folder } = layout.app(app);
    if (!deployed || !existsSync(data)) return [];
    const file = join(folder, settingsFile);
    const settings = existsSync(file)
      ? readAppSettings(readFileSync(file, "utf8"), () => {})
      : undefined;
    return [
      {
        ...{ app, name: deployed.about.name },
        isLeftOut: settings?.backup === false,
      },
    ];
  });
}

/** What goes to a target. */
export const itemsFor = (
  target: BackupTarget,
  { folders }: Settings,
  apps: ReturnType<typeof appsWithData>,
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
