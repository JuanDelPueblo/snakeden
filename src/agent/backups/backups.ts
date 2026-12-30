import { rm } from "node:fs/promises";
import { type BackupTarget, slugOf } from "../../config/backup.ts";
import { type Layout, layoutOf } from "../apps/layout.ts";
import { endLeftovers, withMark } from "../apps/leftovers.ts";
import { isMountPoint } from "../apps/machine.ts";
import { AppStates } from "../apps/state.ts";
import type { AppEngine, AppResult } from "../apps/types.ts";
import { Volumes } from "../apps/volumes.ts";
import { run as runProgram, type Run } from "../run.ts";
import type { Step } from "../system.ts";
import { freeBytesOf } from "./access.ts";
import { Disks } from "./disks.ts";
import { type FolderSnapshots, Freezer, ZfsFolders } from "./frozen.ts";
import { type BackupLayout, backupLayoutOf, isSame, tagOf } from "./layout.ts";
import { type OpenRepository, Repositories } from "./repositories.ts";
import { isFromFuture, TargetProblem } from "./restic.ts";
import { Restores } from "./restores.ts";
import { errorText, findDamage, runBackup, type Stopped } from "./runs.ts";
import {
  alertsFor,
  isDue,
  isOld,
  isTestDue,
  nextOf,
  nextRun,
} from "./schedule.ts";
import { readSecrets } from "./secrets.ts";
import {
  appsOf,
  itemsFor,
  readSettings,
  requireTarget,
  type Settings,
} from "./settings.ts";
import { BackupState } from "./state.ts";
import {
  type BackupEntry,
  type BackupFiles,
  BackupProblem,
  type BackupResult,
  type Backups,
  type BackupsReport,
  type Item,
  type ItemReport,
  type ItemRun,
  type MachineRestore,
  type TargetBackups,
  type TargetReport,
  type TestResult,
  type VmCopiesInfo,
  type VmCopyRestore,
  type VmReport,
} from "./types.ts";
import { VmCopies } from "./vm-copies.ts";

export type BackupsOptions = {
  /** The name of the folder of this machine in the config repo. */
  machine: string;
  /** What the main branch has now. It has to answer without a network too. */
  files: () => Promise<BackupFiles>;
  /** The age key of this machine. It's never in a backup. */
  keyFile: string;
  engine: Pick<AppEngine, "list" | "restoreData">;
  /** Where everything is. */
  root?: string;
  /** Whether somebody else looks after the VMs. What machine.toml says about their copies is for later then. */
  hasForeignVms?: boolean;
  /** Where disks get mounted that somebody plugs in. */
  disks?: string;
  /** Files below `root` without which this machine isn't the one that the den knows. Its keys by default. */
  machineFiles?: string[];
  // The rest is for tests.
  run?: Run;
  isMounted?: (path: string) => boolean;
  folders?: FolderSnapshots;
  /** Where Linux has a link to each file system, by its UUID. */
  diskLinks?: string;
  everyMs?: number;
  patienceMs?: number;
};

export const createBackups = (options: BackupsOptions): Backups =>
  new Service(options);

type Busy = {
  step: string;
  startedAt: string;
  controller: AbortController;
  why?: Stopped;
  /** Where each item of a backup that runs is, by its tag. It's only in memory. */
  items: Map<string, ItemRun>;
  done: Promise<unknown>;
  /** A restore can't be ended safely halfway through, so a hold waits for it instead of stopping it. */
  canStop: boolean;
};

const hour = 3_600_000;

class Service implements Backups {
  private readonly options: BackupsOptions;
  private readonly root: string;
  private readonly apps: Layout;
  private readonly layout: BackupLayout;
  private readonly run: Run;
  private readonly states: AppStates;
  private readonly state: BackupState;
  private readonly disks: Disks;
  private readonly freezer: Freezer;
  private readonly repositories: Repositories;
  private readonly restores: Restores;
  private readonly vmCopies: VmCopies;

  /** What runs, by the name of the target. VMs have one too. */
  private readonly busy = new Map<string, Busy>();
  /** Restores, which nobody interrupts. */
  private readonly restoring = new Set<Promise<unknown>>();
  /** Target volumes that a VM restore is writing right now. */
  private readonly restoringVmDisks = new Set<string>();
  private isHeld = false;
  /** The disks that were there at the last look. */
  private readonly seen = new Map<string, boolean>();
  private known?: { text: string; settings: Settings };
  private lastError = "";
  /** Targets whose last run couldn't even write down how it went, by the time when they may try again. */
  private readonly waiting = new Map<string, number>();
  private wake: () => void = () => {};

  constructor(options: BackupsOptions) {
    this.options = options;
    this.root = options.root ?? "/var/lib/snakeden";
    this.apps = layoutOf(this.root);
    this.layout = backupLayoutOf(this.root);
    this.run = withMark(options.run ?? runProgram, this.layout.top);
    const { run, layout, apps } = this;
    const { machine, engine } = options;
    const { machineFiles = ["state.json", "state.copy.json"] } = options;
    const isMounted = options.isMounted ?? isMountPoint;
    const volumes = new Volumes(run);
    this.states = new AppStates(apps);
    this.state = new BackupState(layout);
    this.disks = new Disks({
      run,
      places: options.disks ?? "/run/snakeden/disk",
      temporary: this.layout.temporary,
      ...(options.diskLinks && { links: options.diskLinks }),
    });
    this.freezer = new Freezer({
      ...{ run, machine, apps, layout, states: this.states, volumes },
      ...{ folders: options.folders ?? new ZfsFolders(run), machineFiles },
      ...(options.patienceMs && { patienceMs: options.patienceMs }),
    });
    this.repositories = new Repositories({
      ...{ run, machine, layout, state: this.state, disks: this.disks },
      isMounted,
    });
    this.restores = new Restores({
      ...{ run, apps, layout, state: this.state, volumes, engine },
      ...{ machineFiles, isMounted },
    });
    this.vmCopies = new VmCopies(run);
  }

  async recover(): Promise<void> {
    await endLeftovers(this.layout.top);
    // One that fails must not keep the others from being cleared away.
    for (const clear of [
      () => this.disks.clear(),
      () => this.freezer.clear(),
      () => this.restores.clear(),
      () => rm(this.layout.temporary, { recursive: true, force: true }),
    ]) {
      try {
        await clear();
      } catch (error) {
        console.error("Couldn't clear away an old backup:", error);
      }
    }
  }

  async report(): Promise<BackupsReport> {
    const settings = await this.settings();
    const now = new Date();
    const apps = appsOf(this.states, this.apps);
    const reportOf = (item: Item, name: string): ItemReport => {
      const good = settings.targets
        .filter((target) =>
          itemsFor(target, settings, apps).some((one) => isSame(one, item)),
        )
        .map(({ name }) => ({
          target: name,
          last: this.state
            .target(name)
            .good.find((one) => isSame(one.item, item)),
          run: this.busy.get(name)?.items.get(tagOf(item)),
        }));
      const note = good.find(({ last }) => last?.note)?.last?.note;
      return {
        ...{ item, name },
        backups: good.map(({ target, last, run }) => ({
          target,
          ...(last && { at: last.at, bytes: last.bytes }),
          ...(run && { run }),
        })),
        ...(note && { note }),
      };
    };
    const items: ItemReport[] = [
      ...apps.map(({ app, name, isLeftOut, problem }) => ({
        ...reportOf({ kind: "app", app }, name),
        ...(isLeftOut && { isLeftOut }),
        ...(problem && !isLeftOut && { problem }),
      })),
      ...settings.folders.map(({ path }) =>
        reportOf({ kind: "folder", path }, path),
      ),
    ];
    return {
      ...(settings.problem && { problem: settings.problem }),
      targets: settings.targets.map((target) => this.reportOf(target, now)),
      items,
      vms: settings.vms.map((vm) => this.reportOfVm(vm)),
    };
  }

  async watch(
    tell: (report: BackupsReport) => void,
    signal: AbortSignal,
  ): Promise<void> {
    let last = "";
    let nextLook = 0;
    const { everyMs = 15_000 } = this.options;
    while (!signal.aborted) {
      const woken = new Promise<void>((resolve) => {
        this.wake = resolve;
      });
      try {
        // Being woken only means that there is something new to tell.
        if (performance.now() >= nextLook) {
          nextLook = performance.now() + everyMs;
          await this.lookAfter();
        }
        const report = await this.report();
        const text = JSON.stringify(report);
        if (text !== last) tell(report);
        last = text;
        this.lastError = "";
      } catch (error) {
        // It would fill the log if it came every time.
        const text = String(error);
        if (text !== this.lastError)
          console.error("Couldn't look after the backups:", error);
        this.lastError = text;
      }
      // At most once a second, however often something changes.
      await pause(Math.min(1_000, everyMs), signal);
      await Promise.race([woken, pause(everyMs, signal)]);
    }
  }

  async backUp(name: string, step?: Step): Promise<BackupResult> {
    return requireSuccess(await this.tryBackUp(name, step));
  }

  async copyVm(name: string, step?: Step): Promise<void> {
    const { vms } = await this.settings();
    const vm = vms.find((one) => one.name === name);
    if (!vm) {
      throw new BackupProblem(`machine.toml has no backup of a VM "${name}".`);
    }
    await this.work(keyOfVm(name), step, async (step, busy) => {
      const startedAt = new Date().toISOString();
      this.state.updateVm(vm, { startedAt });
      try {
        await this.vmCopies.copy(vm, step, busy.controller.signal);
        const goodAt = startedAt;
        this.state.updateVm(vm, { goodAt, problem: undefined });
      } catch (error) {
        const problem = busy.why
          ? "Stopped before it was done."
          : errorText(error);
        this.state.updateVm(vm, { problem });
        throw new BackupProblem(problem);
      }
    });
  }

  async listVmCopies(name: string): Promise<VmCopiesInfo> {
    if (this.isHeld) throw new BackupProblem(heldText);
    const vm = await this.findVm(name);
    try {
      const copies = await this.vmCopies.list(vm);
      return { disk: vm.disk, to: vm.to, copies };
    } catch (error) {
      throw new BackupProblem(errorText(error));
    }
  }

  async restoreVmCopy(
    name: string,
    request: VmCopyRestore,
    step?: Step,
  ): Promise<void> {
    await this.work(
      keyOfVm(name),
      step,
      async (step, busy) => {
        const vm = await this.findVm(name);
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
        if (this.restoringVmDisks.has(request.disk)) {
          throw new BackupProblem(
            "Another restore writes to that disk at the moment. Wait until it's done.",
          );
        }
        this.restoringVmDisks.add(request.disk);
        try {
          await this.vmCopies.restore(
            vm,
            {
              snapshot: request.snapshot,
              guid: request.guid,
              disk: request.disk,
            },
            step,
            // A hold waits for this, and stopping halfway could leave a half-written disk.
            busy.controller.signal,
          );
        } catch (error) {
          throw new BackupProblem(errorText(error));
        } finally {
          this.restoringVmDisks.delete(request.disk);
        }
      },
      { canStop: false },
    );
  }

  /** A VM whose disk and copies machine.toml names now. */
  private async findVm(name: string) {
    const { vms } = await this.settings();
    const vm = vms.find((one) => one.name === name);
    if (!vm) {
      throw new BackupProblem(`machine.toml has no backup of a VM "${name}".`);
    }
    return vm;
  }

  async stop(name: string): Promise<void> {
    const busy = this.busy.get(name) ?? this.busy.get(keyOfVm(name));
    if (!busy) return;
    this.interrupt(busy, "person");
    await busy.done;
  }

  async check(name: string, step?: Step): Promise<void> {
    await this.withRepository(name, step, async ({ restic }, step) => {
      const title = "Reading all backups again";
      step(title);
      const damage = await findDamage(restic, { number: 1, of: 1 }, (part) =>
        step(`${title}, ${Math.floor(part * 100)} %`),
      );
      this.state.updateTarget(name, {
        checkedAt: new Date().toISOString(),
        ...{ damage, isDamagedInside: damage !== undefined },
      });
      if (damage) {
        throw new BackupProblem(
          `Some backups in "${name}" are damaged. Repair them. The check says: ${damage}`,
        );
      }
    });
  }

  async repair(name: string, step?: Step): Promise<BackupResult> {
    const target = requireTarget(await this.settings(), name);
    const result = await this.work(name, step, async (step, busy) => {
      await this.withOpen(target, step, busy, async ({ restic }) => {
        step("Reading everything and taking out what is damaged");
        await restic.removeDamaged();
      });
      // What is still on this machine comes back, also into the old backups. The rest shows afterwards.
      const first = await this.runNow(target, step, busy);
      if (busy.why) return first;
      await this.withOpen(target, step, busy, async ({ restic }) => {
        step("Repairing the backups that miss something");
        await restic.repairBackups();
        step("Reading all backups again");
        const damage = await restic.check({ number: 1, of: 1 });
        this.state.updateTarget(name, {
          checkedAt: new Date().toISOString(),
          ...{ damage, isDamagedInside: damage !== undefined },
        });
        if (damage) {
          throw new BackupProblem(
            `The backups in "${name}" can't be repaired. Give the target another name and place in machine.toml, so that new ones begin there. The check says: ${damage}`,
          );
        }
      });
      return await this.runNow(target, step, busy);
    });
    return requireSuccess(result);
  }

  async removeFuture(
    name: string,
    backups: string[],
    step?: Step,
  ): Promise<void> {
    await this.withRepository(name, step, async ({ restic }, step) => {
      step("Deleting backups");
      const future = (await restic.backups()).filter(isFromFuture);
      const isOther = (id: string) => !future.some((one) => one.id === id);
      if (backups.some(isOther)) {
        throw new BackupProblem(
          "Only backups that are dated in the future can be deleted. Look at them again.",
        );
      }
      await restic.remove(backups);
      const left = future.filter(({ id }) => !backups.includes(id));
      this.state.updateTarget(name, { future: left.map(({ id }) => id) });
    });
  }

  async testRestore(name: string, step?: Step): Promise<TestResult> {
    return await this.withRepository(name, step, async ({ restic }, step) => {
      const test = await this.restores.test(restic, name, step);
      this.state.updateTarget(name, { test });
      return test;
    });
  }

  async list(
    filter: { target?: string; item?: Item } = {},
  ): Promise<TargetBackups[]> {
    const { targets } = await this.settings();
    const { target: only, item: wanted } = filter;
    return await Promise.all(
      targets
        .filter(({ name }) => !only || name === only)
        .map(async ({ name }): Promise<TargetBackups> => {
          try {
            const backups = await this.reading(name, ({ restic }) =>
              restic.backups(),
            );
            return {
              target: name,
              backups: backups
                .filter(({ item }) => !wanted || isSame(item, wanted))
                .map(({ isIncomplete, ...rest }) => ({
                  ...rest,
                  ...(isIncomplete && { isIncomplete }),
                  ...(isFromFuture(rest) && { isFromFuture: true }),
                })),
            };
          } catch (error) {
            // Before the first backup, nothing is wrong.
            const isNew =
              error instanceof TargetProblem &&
              error.kind === "missing" &&
              !this.state.target(name).repository;
            return {
              ...{ target: name, backups: [] },
              ...(!isNew && { problem: errorText(error) }),
            };
          }
        }),
    );
  }

  async browse(
    target: string,
    backup: string,
    path: string,
  ): Promise<BackupEntry[]> {
    return await this.reading(target, ({ restic }) =>
      this.restores.browse(restic, backup, path),
    );
  }

  async restoreFiles(
    from: { target: string; backup: string; path: string },
    step: Step = () => {},
  ): Promise<{ path: string }> {
    return await this.restore(from.target, step, ({ restic }) =>
      this.restores.files(restic, from.backup, from.path, step),
    );
  }

  async restoreApp(
    from: Parameters<Backups["restoreApp"]>[0],
    step: Step = () => {},
  ): Promise<AppResult> {
    const { target, backup, version = "now", accepts } = from;
    const options = { version, ...(accepts && { accepts }) };
    return await this.restore(target, step, ({ restic }) =>
      this.restores.app(restic, backup, options, step),
    );
  }

  async restoreMachine(
    target: string,
    step: Step = () => {},
  ): Promise<MachineRestore> {
    return await this.restore(target, step, ({ restic }) =>
      this.restores.machine(restic, step),
    );
  }

  async hold(): Promise<() => void> {
    if (this.isHeld) throw new BackupProblem(heldText);
    this.isHeld = true;
    for (const busy of this.busy.values()) this.interrupt(busy, "hold");
    await Promise.all([...this.busy.values()].map(({ done }) => done));
    await Promise.allSettled(this.restoring);
    return () => {
      this.isHeld = false;
      this.wake();
    };
  }

  private async tryBackUp(name: string, step?: Step): Promise<BackupResult> {
    const target = requireTarget(await this.settings(), name);
    return await this.work(name, step, (step, busy) =>
      this.runNow(target, step, busy),
    );
  }

  private async runNow(
    target: BackupTarget,
    step: Step,
    busy: Busy,
  ): Promise<BackupResult> {
    const { name } = target;
    const isGone = () => this.interrupt(busy, "pulled");
    return await this.watchingDisk(target, isGone, async () => {
      const settings = await this.settings();
      const apps = appsOf(this.states, this.apps);
      return await runBackup({
        target,
        items: itemsFor(target, settings, apps),
        slot: slugOf(name),
        open: async (signal) =>
          await this.repositories.open(target, await this.secrets(), {
            ...{ mayCreate: true, signal, ...telling(step) },
          }),
        freezer: this.freezer,
        state: this.state,
        signal: busy.controller.signal,
        stopped: () => busy.why,
        step,
        progress: busy.items,
      });
    });
  }

  /** What the clock and the disks bring. */
  private async lookAfter(): Promise<void> {
    if (this.isHeld) return;
    const { targets, vms } = await this.settings();
    const now = new Date();
    for (const target of targets) {
      const { name } = target;
      const state = this.state.target(name);
      // From here on, the schedule counts.
      if (!state.since) this.state.updateTarget(name, {});
      const disk =
        target.kind === "disk" ? this.lookFor(target.uuid) : undefined;
      if (disk?.isNew) {
        this.state.updateTarget(name, { seenAt: now.toISOString() });
      }
      if (this.busy.has(name) || !isDue(target, state, now, disk)) continue;
      if ((this.waiting.get(name) ?? 0) > performance.now()) continue;
      void this.doDue(target);
    }
    for (const vm of vms) {
      const { name, schedule } = vm;
      const { since, startedAt, problem } = this.state.vm(vm);
      if (!since) this.state.updateVm(vm, {});
      if (this.busy.has(keyOfVm(name))) continue;
      const from = new Date(startedAt || since || now);
      const isRetry = problem && isOld(startedAt, now, hour);
      if (from <= now && nextOf(schedule, from) > now && !isRetry) continue;
      this.copyVm(name).catch(() => {});
    }
  }

  private async doDue(target: BackupTarget): Promise<void> {
    const { name } = target;
    try {
      const { succeeded } = await this.tryBackUp(name);
      const state = this.state.target(name);
      if (succeeded && isTestDue(state, new Date())) {
        await this.testRestore(name);
      }
    } catch (error) {
      // The state has what a person needs to know, unless the disk of the system is full, for example.
      if (error instanceof BackupProblem) return;
      console.error(`The backup to ${name} went wrong:`, error);
      this.waiting.set(name, performance.now() + 10 * 60_000);
    }
  }

  private lookFor(uuid: string): { isThere: boolean; isNew: boolean } {
    const isThere = this.disks.isThere(uuid);
    const isNew = isThere && this.seen.get(uuid) === false;
    this.seen.set(uuid, isThere);
    return { isThere, isNew };
  }

  /** Does something with a target that must not happen twice at the same time. */
  private async work<T>(
    key: string,
    outerStep: Step | undefined,
    work: (step: Step, busy: Busy) => Promise<T>,
    options: { canStop?: boolean } = {},
  ): Promise<T> {
    if (this.isHeld) throw new BackupProblem(heldText);
    if (this.busy.has(key)) {
      throw new BackupProblem(
        "Something else runs there at the moment. Try again when it's done, or stop it.",
      );
    }
    const { promise: done, resolve } = Promise.withResolvers<void>();
    const busy: Busy = {
      ...{ step: "", startedAt: new Date().toISOString(), done },
      controller: new AbortController(),
      items: new Map(),
      canStop: options.canStop ?? true,
    };
    this.busy.set(key, busy);
    const step = (title: string) => {
      if (busy.step === title) return;
      busy.step = title;
      outerStep?.(title);
      this.wake();
    };
    try {
      return await work(step, busy);
    } finally {
      this.busy.delete(key);
      resolve();
      this.wake();
    }
  }

  /** The same with its repository, for everything except a backup. */
  private async withRepository<T>(
    name: string,
    outerStep: Step | undefined,
    work: (repository: OpenRepository, step: Step) => Promise<T>,
  ): Promise<T> {
    const target = requireTarget(await this.settings(), name);
    return await this.work(name, outerStep, (step, busy) =>
      this.withOpen(target, step, busy, (opened) => work(opened, step)),
    );
  }

  private async withOpen<T>(
    target: BackupTarget,
    step: Step,
    busy: Busy,
    work: (repository: OpenRepository) => Promise<T>,
  ): Promise<T> {
    const isGone = () => this.interrupt(busy, "pulled");
    return await this.watchingDisk(target, isGone, async () => {
      const { signal } = busy.controller;
      step("Connecting to the backups");
      const opened = await this.repositories.open(
        target,
        await this.secrets(),
        {
          ...{ signal, ...telling(step) },
        },
      );
      let isSure = false;
      try {
        const result = await work(opened);
        isSure = true;
        return result;
      } finally {
        await opened.close(isSure);
      }
    });
  }

  /** Something that a person waits for, next to a backup that may run. */
  private async reading<T>(
    name: string,
    work: (repository: OpenRepository) => Promise<T>,
    step: Step = () => {},
  ): Promise<T> {
    if (this.isHeld) throw new BackupProblem(heldText);
    const target = requireTarget(await this.settings(), name);
    const controller = new AbortController();
    const { signal } = controller;
    const go = async () => {
      const secrets = await this.secrets();
      const opened = await this.repositories.open(target, secrets, {
        ...{ signal, onlyReads: true, ...telling(step) },
      });
      try {
        return await work(opened);
      } finally {
        await opened.close();
      }
    };
    try {
      const isGone = () => controller.abort();
      return await this.watchingDisk(target, isGone, go);
    } catch (error) {
      if (!signal.aborted) throw error;
      throw new BackupProblem("The disk was pulled out before this was done.");
    }
  }

  private async restore<T>(
    name: string,
    step: Step,
    work: (repository: OpenRepository) => Promise<T>,
  ): Promise<T> {
    const restoring = this.reading(name, work, step);
    this.restoring.add(restoring);
    try {
      return await restoring;
    } finally {
      this.restoring.delete(restoring);
    }
  }

  /** Restic would wait a long time for a disk that isn't there any more. */
  private async watchingDisk<T>(
    target: BackupTarget,
    isGone: () => void,
    work: () => Promise<T>,
  ): Promise<T> {
    if (target.kind !== "disk") return await work();
    const looking = setInterval(() => {
      if (this.disks.isThere(target.uuid)) return;
      // When it comes back before the next look, it still counts as plugged in anew.
      this.seen.set(target.uuid, false);
      isGone();
    }, 1_000);
    try {
      return await work();
    } finally {
      clearInterval(looking);
    }
  }

  private interrupt(busy: Busy, why: Stopped): void {
    if (!busy.canStop || busy.controller.signal.aborted) return;
    busy.why = why;
    busy.controller.abort();
  }

  private async settings(): Promise<Settings> {
    const { machineToml = "" } = await this.options.files();
    if (this.known?.text !== machineToml) {
      const settings = readSettings(machineToml);
      if (this.options.hasForeignVms) settings.vms = [];
      this.known = { text: machineToml, settings };
      // A broken machine.toml may have hidden a VM, so wait until it can be read again.
      if (!settings.problem) this.state.adoptLegacyVms(settings.vms);
    }
    return this.known.settings;
  }

  private async secrets() {
    const { run, layout } = this;
    const { keyFile } = this.options;
    return await readSecrets(await this.options.files(), {
      ...{ run, keyFile, layout },
    });
  }

  private reportOf(target: BackupTarget, now: Date): TargetReport {
    const { name, kind } = target;
    const state = this.state.target(name);
    const busy = this.busy.get(name);
    const next = nextRun(target, state, now);
    const [last] = state.results;
    const { goodAt, bytes, checkedAt, test, seenAt } = state;
    const isThere = kind === "disk" && this.disks.isThere(target.uuid);
    const freeBytes = kind === "folder" ? freeIn(target.path) : undefined;
    return {
      ...{ name, kind },
      ...(busy && { busy: { step: busy.step, startedAt: busy.startedAt } }),
      ...(goodAt && { goodAt }),
      ...(last && { last }),
      ...(next && kind !== "disk" && { nextAt: next.toISOString() }),
      ...(kind === "disk" && {
        disk: {
          isThere,
          ...(seenAt && { seenAt }),
          mayBeRemoved:
            isThere &&
            !busy &&
            // After a failure, it's needed again soon.
            last?.succeeded === true &&
            !isDue(target, state, now, { isThere, isNew: false }),
        },
      }),
      ...(bytes !== undefined && { bytes }),
      ...(freeBytes !== undefined && { freeBytes }),
      ...(checkedAt && { checkedAt }),
      ...(test && { test }),
      alerts: alertsFor(target, state, now),
    };
  }

  private reportOfVm(vm: Settings["vms"][number]): VmReport {
    const { name, schedule } = vm;
    const { goodAt, startedAt, since, problem } = this.state.vm(vm);
    const busy = this.busy.get(keyOfVm(name));
    const from = new Date(startedAt || since || Date.now());
    return {
      name,
      ...(busy && { busy: { step: busy.step, startedAt: busy.startedAt } }),
      ...(goodAt && { goodAt }),
      nextAt: nextOf(schedule, from).toISOString(),
      ...(problem && { problem }),
    };
  }
}

const telling = (step: Step) => ({
  onWait: () => step("Waiting until something else is done there"),
  onCheck: () => step("Checking the disk"),
});

function requireSuccess(result: BackupResult): BackupResult {
  if (result.succeeded) return result;
  throw new BackupProblem(result.message);
}

const heldText =
  "The system is being changed or restarted. Try again when that is done.";
/** The name of a target has no colon. */
const keyOfVm = (name: string) => `vm:${name}`;

function freeIn(folder: string): number | undefined {
  try {
    // Every small change would be news otherwise.
    return Math.floor(freeBytesOf(folder) / 1e9) * 1e9;
  } catch {
    // Its pool isn't there, or nothing was ever written to it.
    return undefined;
  }
}

async function pause(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  const { promise, resolve } = Promise.withResolvers<void>();
  const go = () => resolve();
  const timer = setTimeout(go, ms);
  signal.addEventListener("abort", go, { once: true });
  await promise;
  clearTimeout(timer);
  signal.removeEventListener("abort", go);
}
