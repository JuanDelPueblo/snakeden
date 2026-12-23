import { existsSync, readdirSync } from "node:fs";
import { copyFile, mkdir, realpath, rm, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { isIn, type Layout } from "../apps/layout.ts";
import { isMountPoint, mountPoints } from "../apps/machine.ts";
import type { AppStates } from "../apps/state.ts";
import { AppProblem } from "../apps/types.ts";
import type { Volumes } from "../apps/volumes.ts";
import type { Run } from "../run.ts";
import { writeSafely } from "../store.ts";
import {
  type BackupLayout,
  dataFolder,
  folderNameOf,
  manifestFile,
  shortHash,
} from "./layout.ts";
import { type Manifest, survey } from "./survey.ts";
import { BackupProblem, type Item } from "./types.ts";
import { Zfs } from "./zfs.ts";

/** Something as it was at one moment, while the original goes on to change. */
export type Frozen = {
  /** Has the data and the manifest. It's the same path each time. */
  folder: string;
  manifest: Manifest;
  /** What isn't in it although it should be. */
  problem?: string;
  /** What isn't in it, although somebody may think so. */
  note?: string;
};

/** Shows a folder of a pool as it was at one moment. */
export interface FolderSnapshots {
  /** `slot` tells apart what is read at the same time. It answers with what isn't in it. */
  take(path: string, to: string, slot: string): Promise<string | undefined>;
  release(to: string, slot: string): Promise<void>;
}

export type FreezerOptions = {
  run: Run;
  machine: string;
  apps: Layout;
  layout: BackupLayout;
  states: AppStates;
  volumes: Volumes;
  folders: FolderSnapshots;
  /** Files below the folder of the agent, without which this machine isn't the one that the den knows. */
  machineFiles: string[];
  /** How long to wait for an app that is being changed. */
  patienceMs?: number;
};

export class Freezer {
  private readonly options: FreezerOptions;

  constructor(options: FreezerOptions) {
    this.options = options;
  }

  /** Undefined when it isn't there any more. `thaw` has to be called afterwards, however it went. */
  async freeze(
    item: Item,
    slot: string,
    signal?: AbortSignal,
  ): Promise<Frozen | undefined> {
    const { machine, run } = this.options;
    await this.thaw(item, slot);
    const folder = this.folderOf(item, slot);
    const data = join(folder, dataFolder);
    await mkdir(folder, { recursive: true, mode: 0o700 });
    const at = new Date().toISOString();
    let app: Manifest["app"];
    let note: string | undefined;
    let gap: string | undefined;
    if (item.kind === "app") {
      const frozen = await this.freezeApp(item.app, data, signal);
      if (!frozen) return undefined;
      ({ app, gap } = frozen);
    } else if (item.kind === "folder") {
      note = await this.options.folders.take(item.path, data, slot);
    } else {
      await this.copyMachine(data);
    }
    const { problem = gap, ...content } = await survey(run, data, signal);
    const manifest = {
      ...{ machine, item, at, content },
      ...(app && { app }),
    };
    writeSafely(join(folder, manifestFile), JSON.stringify(manifest));
    return {
      ...{ folder, manifest },
      ...(problem && { problem }),
      ...(note && { note }),
    };
  }

  async thaw(item: Item, slot: string): Promise<void> {
    const folder = this.folderOf(item, slot);
    const data = join(folder, dataFolder);
    if (item.kind === "folder") await this.options.folders.release(data, slot);
    await this.removeAll(folder);
  }

  /** Removes everything that an interruption has left. */
  async clear(): Promise<void> {
    const { frozen } = this.options.layout;
    if (!existsSync(frozen)) return;
    for (const slot of readdirSync(frozen)) {
      for (const name of readdirSync(join(frozen, slot))) {
        const folder = join(frozen, slot, name);
        if (name.startsWith("folder-")) {
          await this.options.folders.release(join(folder, dataFolder), slot);
        }
        await this.removeAll(folder);
      }
    }
  }

  /**
   * An update replaces the data and can put the old one back, so what is there in the middle of one
   * belongs to no version. The engine writes a change down before it begins, and so it shows here.
   */
  private async freezeApp(
    app: string,
    data: string,
    signal: AbortSignal | undefined,
  ): Promise<{ app: Manifest["app"]; gap?: string } | undefined> {
    const { apps, states, volumes, patienceMs = 15 * 60_000 } = this.options;
    const deadline = performance.now() + patienceMs;
    const source = apps.app(app).data;
    const look = () => {
      const { change, deployed, history } = states.read(app);
      return { change, deployed, last: history[0]?.id };
    };
    for (;;) {
      const before = look();
      if (!before.change) {
        if (!before.deployed) return undefined;
        if (!existsSync(source)) {
          throw new BackupProblem(`The data of this app isn't in ${source}.`);
        }
        await volumes.copy(source, data, { readOnly: true });
        const after = look();
        const isSame =
          !after.change &&
          after.last === before.last &&
          after.deployed?.at === before.deployed.at;
        if (isSame) {
          const { commit, folder, about, services } = before.deployed;
          const images = services.map(({ name, image }) => ({
            ...{ service: name, image },
          }));
          const gap = await this.gapIn(source);
          return {
            app: { name: about.name, commit, folder, images },
            ...(gap && { gap }),
          };
        }
        await volumes.remove(data);
      }
      if (before.change?.stuck) {
        throw new BackupProblem(
          "A change of this app got stuck, so its data isn't in order. Look at the app first.",
        );
      }
      if (performance.now() > deadline) {
        throw new BackupProblem("This app was being changed the whole time.");
      }
      signal?.throwIfAborted();
      await Bun.sleep(Math.min(5_000, patienceMs / 10));
    }
  }

  /** A volume or a mounted disk in the data of an app isn't in a snapshot of it. */
  private async gapIn(source: string): Promise<string | undefined> {
    try {
      await this.options.volumes.requireWhole(source);
      return undefined;
    } catch (error) {
      if (error instanceof AppProblem) return error.message;
      throw error;
    }
  }

  private async copyMachine(data: string): Promise<void> {
    const { layout, machineFiles } = this.options;
    await mkdir(data, { mode: 0o700 });
    for (const file of machineFiles) {
      const source = join(layout.root, file);
      if (!existsSync(source)) continue;
      await mkdir(dirname(join(data, file)), { recursive: true });
      await copyFile(source, join(data, file));
    }
  }

  private async removeAll(folder: string): Promise<void> {
    const data = join(folder, dataFolder);
    // Then this would delete something else than a copy.
    if (isMountPoint(data)) throw new Error(`${data} is still in use.`);
    await this.options.volumes.remove(data);
    await rm(folder, { recursive: true, force: true });
  }

  private folderOf(item: Item, slot: string): string {
    return join(this.options.layout.frozen, slot, folderNameOf(item));
  }
}

/** Snapshots of ZFS, mounted where restic reads them. */
export class ZfsFolders implements FolderSnapshots {
  private readonly run: Run;
  private readonly zfs: Zfs;

  constructor(run: Run) {
    this.run = run;
    this.zfs = new Zfs(run);
  }

  async take(
    given: string,
    to: string,
    slot: string,
  ): Promise<string | undefined> {
    // On the system of SnakeDen, /mnt is a link, and Linux names the folders behind it.
    const path = await withoutLinks(given);
    const mounted = await this.zfs.mounted();
    const top = mounted
      .filter(({ folder }) => isIn(folder, path))
      .sort((a, b) => b.folder.length - a.folder.length)[0];
    // Without its pool, the folder can be there and empty.
    if (!top || !(await stat(path).catch(() => undefined))?.isDirectory()) {
      throw new BackupProblem(
        `The folder ${given} isn't there. Check that its pool is open.`,
      );
    }
    // In the place of a locked dataset, there is an empty folder, which would look like a good backup.
    let locked: { dataset: string } | undefined;
    for (const { dataset, folder } of await this.zfs.unmounted()) {
      const place = await withoutLinks(folder);
      const isMissing =
        isIn(path, place) || (isIn(place, path) && isIn(top.folder, place));
      if (isMissing) locked ??= { dataset };
    }
    if (locked) {
      throw new BackupProblem(
        `The dataset ${locked.dataset} isn't mounted, so its files can't be saved. Unlock or mount it.`,
      );
    }
    const name = snapshotOf(slot, to);
    await this.zfs.snapshot(top.dataset, name, true);
    await mkdir(to, { recursive: true, mode: 0o700 });
    const inside = path.slice(top.folder.length);
    if (inside) {
      const whole = `${to}.whole`;
      await mkdir(whole, { recursive: true, mode: 0o700 });
      await this.mount(`${top.dataset}@${name}`, whole);
      await this.must(["mount", "--bind", join(whole, inside), to]);
    } else {
      await this.mount(`${top.dataset}@${name}`, to);
    }
    // Datasets inside the folder are empty folders in its own snapshot.
    const others = mounted
      .filter(({ folder }) => folder !== path && isIn(path, folder))
      .sort((a, b) => a.folder.length - b.folder.length);
    const saved = others.filter(({ dataset }) =>
      dataset.startsWith(`${top.dataset}/`),
    );
    for (const { dataset, folder } of saved) {
      const place = join(to, folder.slice(path.length));
      await this.mount(`${dataset}@${name}`, place);
    }
    // Anything can be mounted there, such as a USB disk or a share of another computer.
    const missing = mountPoints().filter(
      (one) =>
        one !== path &&
        isIn(path, one) &&
        !saved.some(({ folder }) => folder === one),
    );
    if (missing.length === 0) return undefined;
    const places = missing.map((one) => given + one.slice(path.length));
    return `Something else is mounted at ${[...new Set(places)].join(", ")}, so it isn't in the backup.`;
  }

  async release(to: string, slot: string): Promise<void> {
    for (const place of [to, `${to}.whole`]) {
      while (isMountPoint(place)) {
        await this.must(["umount", "--recursive", "--lazy", place]);
      }
    }
    const name = snapshotOf(slot, to);
    const all = await this.zfs.findSnapshots(name);
    const datasets = all.map((one) => one.slice(0, one.indexOf("@")));
    for (const dataset of datasets) {
      // They go away together with the one above them.
      if (datasets.some((other) => dataset.startsWith(`${other}/`))) continue;
      await this.zfs.destroySnapshot(dataset, name, true);
    }
  }

  private async mount(snapshot: string, to: string): Promise<void> {
    await this.must(["mount", "-t", "zfs", "-o", "ro", snapshot, to]);
  }

  private async must(command: string[]): Promise<void> {
    const { code, error } = await this.run(command);
    if (code !== 0)
      throw new Error(`${command[0]} ended with ${code}: ${error}`);
  }
}

/** The end of a path may not be there, as the folder of a dataset that is locked. */
async function withoutLinks(path: string): Promise<string> {
  const above = dirname(path);
  try {
    return await realpath(path);
  } catch {
    if (above === path) return path;
    return join(await withoutLinks(above), basename(path));
  }
}

/** The name says whose it is, so that nobody else's snapshot is ever destroyed. */
const snapshotOf = (slot: string, to: string) =>
  `snakeden-backup-${shortHash(`${slot} ${to}`)}`;
