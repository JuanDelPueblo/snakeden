import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { layoutOf } from "../apps/layout.ts";
import type { AppEngine } from "../apps/types.ts";
import { type Settings, readSettings, requireTarget } from "./settings.ts";
import {
  BackupDiffers,
  type BackupFiles,
  BackupProblem,
  type BackupResult,
  type Backups,
  type BackupsReport,
  type Item,
  type ListedBackup,
  type MachineRestore,
} from "./types.ts";

type Kept = ListedBackup & { target: string };

/**
 * Backups that are plain copies in a folder, for tests on computers without btrfs and restic. What it's
 * told to do goes through the same settings and the same engine as with the real ones.
 */
export function fakeBackups({
  root,
  store,
  files,
  engine,
  isWaiting = () => false,
}: {
  root: string;
  /** Where the copies are. */
  store: string;
  files: () => Promise<BackupFiles>;
  engine: Pick<AppEngine, "list" | "restoreData">;
  /** For as long as this is true, a backup doesn't end. */
  isWaiting?: () => boolean;
}): Backups {
  const layout = layoutOf(root);
  const index = join(store, "index.json");
  const busy = new Map<string, { step: string; startedAt: string }>();
  const results = new Map<string, BackupResult>();
  const stopped = new Set<string>();
  let isHeld = false;
  let isRunning = 0;

  const all = (): Kept[] =>
    existsSync(index) ? JSON.parse(readFileSync(index, "utf8")) : [];
  const settings = async (): Promise<Settings> =>
    readSettings((await files()).machineToml ?? "");
  const isSame = (a: Item, b: Item) => JSON.stringify(a) === JSON.stringify(b);
  const placeOf = (id: string) => join(store, id);
  function find(target: string, id: string): Kept {
    const found = all().find((one) => one.target === target && one.id === id);
    if (!found) throw new BackupProblem("This backup isn't there anymore.");
    return found;
  }

  async function report(): Promise<BackupsReport> {
    const { targets, problem } = await settings();
    const apps = (await engine.list()).filter(({ deployed }) => deployed);
    return {
      ...(problem && { problem }),
      targets: targets.map(({ name, kind }) => {
        const last = results.get(name);
        return {
          ...{ name, kind, alerts: [] },
          ...(busy.has(name) && { busy: busy.get(name)! }),
          ...(last?.succeeded && { goodAt: last.endedAt }),
          ...(last && { last }),
        };
      }),
      items: apps.map(({ id, about }) => ({
        ...{ item: { kind: "app", app: id }, name: about.name },
        backups: targets.map(({ name }) => ({
          target: name,
          at: all().findLast(
            ({ target, item }) =>
              target === name && isSame(item, { kind: "app", app: id }),
          )?.at,
        })),
      })),
      vms: [],
    };
  }

  const backups: Backups = {
    recover: async () => {},
    report,
    async watch(tell, signal) {
      let told = "";
      while (!signal.aborted) {
        const now = await report();
        if (JSON.stringify(now) !== told) tell(now);
        told = JSON.stringify(now);
        await Bun.sleep(20);
      }
    },
    async backUp(target, step = () => {}) {
      if (isHeld) throw new BackupProblem("The system is being changed.");
      requireTarget(await settings(), target);
      if (!(await files()).secrets) {
        throw new BackupProblem("The file backup.env is missing.");
      }
      const startedAt = new Date().toISOString();
      isRunning++;
      try {
        for (const { id: app, deployed } of await engine.list()) {
          if (!deployed) continue;
          const title = `Backing up ${app}`;
          busy.set(target, { step: title, startedAt });
          step(title);
          while (isWaiting()) {
            if (isHeld || stopped.delete(target)) {
              throw new BackupProblem("It was stopped before it was done.");
            }
            await Bun.sleep(5);
          }
          const kept = all();
          const id = `${kept.length + 1}`.padStart(8, "0");
          mkdirSync(store, { recursive: true });
          cpSync(layout.app(app).data, placeOf(id), { recursive: true });
          const at = new Date().toISOString();
          const own = { id, at, target, item: { kind: "app", app } } as const;
          writeFileSync(index, JSON.stringify([...kept, own]));
        }
        const result: BackupResult = {
          ...{ id: startedAt, target, startedAt, succeeded: true, items: [] },
          endedAt: new Date().toISOString(),
        };
        results.set(target, result);
        return result;
      } finally {
        busy.delete(target);
        isRunning--;
      }
    },
    async copyVm() {},
    async stop(target) {
      if (busy.has(target)) stopped.add(target);
      while (busy.has(target)) await Bun.sleep(5);
    },
    async check(_, step) {
      step?.("Reading all backups again");
    },
    repair: (target, step) => backups.backUp(target, step),
    async removeFuture() {},
    async testRestore() {
      const [first] = all();
      if (!first) throw new BackupProblem("There is nothing to restore yet.");
      const { id: backup, item, at } = first;
      return {
        ...{ at, succeeded: true, item, backup },
        message: "It's fine.",
      };
    },
    async list({ target: only, item: wanted } = {}) {
      const { targets } = await settings();
      return targets
        .filter(({ name }) => !only || name === only)
        .map(({ name }) => ({
          target: name,
          backups: all()
            .filter(
              ({ target, item }) =>
                target === name && (!wanted || isSame(item, wanted)),
            )
            .map(({ target: _, ...backup }) => backup)
            .reverse(),
        }));
    },
    async browse(target, id, path) {
      const folder = join(placeOf(find(target, id).id), path);
      return readdirSync(folder, { withFileTypes: true }).map((entry) => ({
        name: entry.name,
        kind: entry.isDirectory() ? "folder" : "file",
        bytes: statSync(join(folder, entry.name)).size,
      }));
    },
    async restoreFiles({ target, backup, path }) {
      const { id, item } = find(target, backup);
      if (item.kind !== "app") throw new BackupProblem("Only apps are here.");
      const to = `${join(layout.app(item.app).data, path)}.restored`;
      cpSync(join(placeOf(id), path), to, { recursive: true });
      return { path: to };
    },
    async restoreApp({ target, backup, accepts }, step) {
      const { id, item } = find(target, backup);
      if (item.kind !== "app") throw new BackupProblem("That isn't an app.");
      const asks = "One file is missing in it.";
      if (existsSync(join(placeOf(id), "incomplete")) && accepts !== asks) {
        throw new BackupDiffers(asks);
      }
      const data = join(layout.root, "restored", id);
      cpSync(placeOf(id), data, { recursive: true });
      return await engine.restoreData(item.app, { data }, step);
    },
    async restoreMachine(target, step = () => {}) {
      const result: MachineRestore = { apps: [], files: [] };
      for (const { id: app, deployed, changes } of await engine.list()) {
        if (deployed || !changes) continue;
        const item: Item = { kind: "app", app };
        const newest = all().findLast(
          (one) => one.target === target && isSame(one.item, item),
        );
        if (!newest) {
          result.apps.push({ app, outcome: "no-backup" });
          continue;
        }
        const data = join(layout.root, "restored", newest.id);
        cpSync(placeOf(newest.id), data, { recursive: true });
        const { commit } = changes;
        await engine.restoreData(app, { data, commit }, (title) =>
          step(`${app}: ${title}`),
        );
        result.apps.push({ app, outcome: "restored", at: newest.at });
      }
      return result;
    },
    async hold() {
      isHeld = true;
      while (isRunning > 0) await Bun.sleep(5);
      return () => (isHeld = false);
    },
  };
  return backups;
}
