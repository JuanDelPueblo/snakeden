import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { layoutOf } from "../apps/layout.ts";
import type { AppEngine } from "../apps/types.ts";
import type { TestMachine } from "../machine/test-machine.ts";
import { nextOf } from "./schedule.ts";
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
  type VmCopySnapshot,
} from "./types.ts";

type Kept = ListedBackup & { target: string };
type FakeVmCopies = {
  disk: string;
  copies: VmCopySnapshot[];
};
type FakeVmStore = {
  vms: Record<string, FakeVmCopies>;
  disks: Record<string, { vm: string; snapshot: string; guid: string }>;
  nextGuid: number;
};

const defaultDiskSize = 32 * 2 ** 30;

/**
 * Backups that are plain copies in a folder, for tests on computers without btrfs and restic. What it's
 * told to do goes through the same settings and the same engine as with the real ones.
 */
export function fakeBackups({
  root,
  store,
  files,
  engine,
  machine,
  isWaiting = () => false,
}: {
  root: string;
  /** Where the copies are. */
  store: string;
  files: () => Promise<BackupFiles>;
  engine: Pick<AppEngine, "list" | "restoreData">;
  /** The VM service lists restored volumes on the same two pools. */
  machine?: TestMachine;
  /** For as long as this is true, a backup doesn't end. */
  isWaiting?: () => boolean;
}): Backups {
  const layout = layoutOf(root);
  const index = join(store, "index.json");
  const vmFile = join(store, "vm-copies.json");
  const busy = new Map<string, { step: string; startedAt: string }>();
  const results = new Map<string, BackupResult>();
  const stopped = new Set<string>();
  let isHeld = false;
  let isRunning = 0;

  const all = (): Kept[] =>
    existsSync(index) ? JSON.parse(readFileSync(index, "utf8")) : [];
  const settings = async (): Promise<Settings> =>
    readSettings((await files()).machineToml ?? "");
  const emptyVmStore = (): FakeVmStore => ({
    vms: {},
    disks: {},
    nextGuid: 1,
  });
  const vmStore = (): FakeVmStore =>
    existsSync(vmFile)
      ? { ...emptyVmStore(), ...JSON.parse(readFileSync(vmFile, "utf8")) }
      : emptyVmStore();
  const saveVmStore = (state: FakeVmStore) => {
    mkdirSync(store, { recursive: true });
    writeFileSync(vmFile, JSON.stringify(state));
  };
  const vmKey = (name: string) => `vm:${name}`;
  const copyPlace = (vm: { name: string; to: string }) => `${vm.to}/${vm.name}`;
  async function findVm(name: string) {
    const { vms } = await settings();
    const vm = vms.find((one) => one.name === name);
    if (!vm) {
      throw new BackupProblem(`machine.toml has no backup of a VM "${name}".`);
    }
    return vm;
  }
  const isSame = (a: Item, b: Item) => JSON.stringify(a) === JSON.stringify(b);
  const placeOf = (id: string) => join(store, id);
  function find(target: string, id: string): Kept {
    const found = all().find((one) => one.target === target && one.id === id);
    if (!found) throw new BackupProblem("This backup isn't there anymore.");
    return found;
  }

  async function report(): Promise<BackupsReport> {
    const { targets, problem, vms } = await settings();
    const apps = (await engine.list()).filter(({ deployed }) => deployed);
    const stored = vmStore();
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
      vms: vms.map(({ name, disk, to, schedule }) => {
        const place = stored.vms[`${to}/${name}`];
        const goodAt =
          place?.disk === disk ? place.copies.at(-1)?.at : undefined;
        const working = busy.get(vmKey(name));
        return {
          name,
          ...(working && { busy: working }),
          ...(goodAt && { goodAt }),
          nextAt: nextOf(
            schedule,
            goodAt ? new Date(goodAt) : new Date(),
          ).toISOString(),
        };
      }),
    };
  }

  const backups: Backups = {
    recover: async () => {},
    report,
    async watch(tell, signal) {
      const requestFile = join(root, "copy-vm");
      let told = "";
      while (!signal.aborted) {
        if (machine && existsSync(requestFile)) {
          const name = readFileSync(requestFile, "utf8").trim();
          rmSync(requestFile, { force: true });
          if (name) {
            try {
              await backups.copyVm(name);
            } catch (error) {
              console.error(`Couldn't copy the VM ${name}:`, error);
            }
          }
        }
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
              throw new BackupProblem("Stopped before it was done.");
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
    async copyVm(name, step = () => {}) {
      if (isHeld) throw new BackupProblem("The system is being changed.");
      const vm = await findVm(name);
      const key = vmKey(name);
      if (busy.has(key)) {
        throw new BackupProblem(
          "Something else runs there at the moment. Try again when it's done, or stop it.",
        );
      }
      const startedAt = new Date().toISOString();
      busy.set(key, {
        step: `Copying the disk of ${name}`,
        startedAt,
      });
      isRunning++;
      try {
        step(`Copying the disk of ${name}`);
        while (isWaiting()) {
          if (isHeld) throw new BackupProblem("Stopped before it was done.");
          await Bun.sleep(5);
        }
        const state = vmStore();
        const place = copyPlace(vm);
        const known = state.vms[place];
        if (known && known.disk !== vm.disk) {
          throw new BackupProblem(
            `${place} is there already, and it isn't a copy of ${vm.disk}. Rename it, or choose another place.`,
          );
        }
        const copies = known?.copies ?? [];
        const snapshot = nextCopyName(copies.at(-1)?.name);
        const copy = {
          name: snapshot,
          guid: `${state.nextGuid++}`,
          at: new Date().toISOString(),
        };
        state.vms[place] = {
          disk: vm.disk,
          copies: [...copies, copy].slice(-Math.max(vm.keep, 1)),
        };
        saveVmStore(state);
      } finally {
        busy.delete(key);
        isRunning--;
      }
    },
    async listVmCopies(name) {
      if (isHeld) throw new BackupProblem("The system is being changed.");
      const vm = await findVm(name);
      const known = vmStore().vms[copyPlace(vm)];
      if (known && known.disk !== vm.disk) {
        throw new BackupProblem(
          `${copyPlace(vm)} is there already, and it isn't a copy of ${vm.disk}.`,
        );
      }
      return { disk: vm.disk, to: vm.to, copies: known?.copies ?? [] };
    },
    async restoreVmCopy(name, request, step = () => {}) {
      if (isHeld) throw new BackupProblem("The system is being changed.");
      const vm = await findVm(name);
      if (request.source !== vm.disk) {
        throw new BackupProblem(
          `The disk of ${name} is ${vm.disk} now, not ${request.source}. Look at its copies again.`,
        );
      }
      if (request.to !== vm.to) {
        throw new BackupProblem(
          `The copies of ${name} are in ${vm.to} now, not in ${request.to}. Look at them again.`,
        );
      }
      const key = vmKey(name);
      if (busy.has(key)) {
        throw new BackupProblem(
          "Something else runs there at the moment. Try again when it's done, or stop it.",
        );
      }
      const state = vmStore();
      const place = copyPlace(vm);
      const known = state.vms[place];
      if (known && known.disk !== vm.disk) {
        throw new BackupProblem(
          `${place} is there already, and it isn't a copy of ${vm.disk}.`,
        );
      }
      const copy = known?.copies.find(
        ({ name, guid }) => name === request.snapshot && guid === request.guid,
      );
      if (!copy) {
        throw new BackupProblem(
          `That copy of ${name} isn't there anymore. Look at its copies again.`,
        );
      }
      if (
        request.disk === vm.disk ||
        request.disk === place ||
        state.disks[request.disk]
      ) {
        throw new BackupProblem(
          `${request.disk} is there already. Choose a new disk.`,
        );
      }
      if (machine) {
        if (machine.datasets.has(request.disk)) {
          throw new BackupProblem(
            `${request.disk} is there already. Choose a new disk.`,
          );
        }
        const size = machine.datasets.get(vm.disk)?.size ?? defaultDiskSize;
        const made = await machine.run([
          "zfs",
          "create",
          "-V",
          String(size),
          request.disk,
        ]);
        if (made.code !== 0) {
          throw new BackupProblem(
            `Couldn't create ${request.disk}: ${made.error.trim()}`,
          );
        }
      }
      const startedAt = new Date().toISOString();
      busy.set(key, {
        step: `Restoring ${name} to ${request.disk}`,
        startedAt,
      });
      isRunning++;
      try {
        step(`Restoring ${name} to ${request.disk}`);
        state.disks[request.disk] = {
          vm: name,
          snapshot: copy.name,
          guid: copy.guid,
        };
        saveVmStore(state);
      } finally {
        busy.delete(key);
        isRunning--;
      }
    },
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

function nextCopyName(last = ""): string {
  const timeName = (date: Date) =>
    date
      .toISOString()
      .replace(/[-:]/g, "")
      .replace(/\.\d+Z$/, "Z");
  let time = Date.now();
  for (;;) {
    const name = `snakeden-copy-${timeName(new Date(time))}`;
    if (name > last) return name;
    const match = /(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/.exec(last);
    if (!match) {
      time += 1000;
      continue;
    }
    const [, year, month, day, hour, minute, second] = match;
    time =
      Date.parse(`${year}-${month}-${day}T${hour}:${minute}:${second}Z`) + 1000;
  }
}
