import { backupSecretsFile, rcloneFile } from "../config/backup.ts";
import { machineFile } from "../config/check-repo.ts";
import { fitBackups } from "./backup-reports.ts";
import {
  type BackupEntries,
  type ListedBackups,
  type ListedVmCopies,
  mostEntries,
  mostListed,
  mostVmCopies,
} from "./backup-shapes.ts";
import {
  BackupDiffers,
  type BackupFiles,
  BackupProblem,
  type Backups,
  type BackupsReport,
} from "./backups/types.ts";
import { ConfigRepo } from "./apps/config-repo.ts";
import { layoutOf } from "./apps/layout.ts";
import { type FreeDisk, readFreeDisks } from "./free-disks.ts";
import type { BackupsState, Request } from "./protocol.ts";
import type { Run } from "./run.ts";
import { type SealedBackup, sealBackup } from "./seal-backup.ts";
import type { SealOptions } from "./seal-secrets.ts";
import { sleep } from "./connection.ts";
import { shorten } from "./store.ts";
import { AgentProblem, type Step } from "./system.ts";

/** A request about backups that takes a while. */
export type BackupWork = Extract<
  Request,
  {
    kind:
      | "back-up"
      | "check-backups"
      | "repair-backups"
      | "test-restore"
      | "remove-future-backups"
      | "restore-files"
      | "restore-machine";
  }
>;
export type RestoreApp = Extract<Request, { kind: "restore-app" }>;

/** It would work if somebody agreed to something first. */
export class NeedsAgreement extends AgentProblem {
  override name = "NeedsAgreement";
  constructor(
    readonly asks: string,
    message: string,
  ) {
    super(message);
  }
}

const outcomes = {
  "no-backup": "has no backup",
  incomplete: "has only backups that miss something",
  failed: "didn't work",
};

/** What the den takes in one message, with room for what is around the entries. */
const largestEntries = 480 * 1024;

/** The backups of this machine: does what was asked, and tells how they are. */
export class MachineBackups {
  private readonly options: MachineBackupsOptions;
  private readonly backups: Backups;
  private readonly repo: ConfigRepo;
  private known: { commit: string; files: BackupFiles } | undefined;
  private report: BackupsReport | undefined;
  private disks: FreeDisk[] = [];
  private told = "";

  constructor(options: MachineBackupsOptions) {
    this.options = options;
    const { run, root } = options;
    this.repo = new ConfigRepo({ run, folder: layoutOf(root).repo, url: "" });
    this.backups = options.makeBackups(() => this.files());
  }

  /** To call after the apps have recovered, and before anything else about backups. */
  async recover(): Promise<void> {
    await this.backups.recover();
  }

  async watch(signal: AbortSignal): Promise<void> {
    if (this.options.seesDisks !== false) void this.watchDisks(signal);
    await this.backups.watch((report) => {
      this.report = report;
      this.tell();
    }, signal);
  }

  async tellNow(isNewLine = false): Promise<void> {
    if (isNewLine) this.told = "";
    this.report = await this.backups.report();
    this.tell();
  }

  /** Undefined until the first look. */
  current(): BackupsState | undefined {
    const { report, disks, known } = this;
    if (!report) return undefined;
    const hasPassword = /^BACKUP_PASSWORD=/m.test(known?.files.secrets ?? "");
    return fitBackups(report, { hasPassword, disks });
  }

  /** Whether a backup or a copy of a VM runs now. */
  isBusy(): boolean {
    const { targets = [], vms = [] } = this.report ?? {};
    return [...targets, ...vms].some(({ busy }) => busy);
  }

  /** The answer is what else there is to know about a success. */
  async work(request: BackupWork, step: Step): Promise<string | undefined> {
    const { backups } = this;
    const { target } = request;
    switch (request.kind) {
      case "back-up":
        return (await backups.backUp(target, step)).message;
      case "check-backups":
        await backups.check(target, step);
        return undefined;
      case "repair-backups":
        return (await backups.repair(target, step)).message;
      case "test-restore": {
        const { succeeded, message } = await backups.testRestore(target, step);
        if (!succeeded) throw new BackupProblem(message);
        return message;
      }
      case "remove-future-backups":
        await backups.removeFuture(target, request.backups, step);
        return undefined;
      case "restore-files": {
        const { backup, path } = request;
        const place = await backups.restoreFiles(
          { target, backup, path },
          step,
        );
        return `The copy is in ${place.path}.`;
      }
      case "restore-machine":
        return await this.restoreMachine(target, step);
    }
  }

  async restoreApp(
    { app, target, backup, version, accepts }: RestoreApp,
    step: Step,
  ): Promise<string | undefined> {
    step("Looking at the backup");
    // The den says which app it's about, and the person has agreed to that one only.
    const [listed] = await this.backups.list({
      ...{ target, item: { kind: "app", app } },
    });
    if (listed?.problem) throw new BackupProblem(listed.problem);
    if (!listed?.backups.some(({ id }) => id === backup)) {
      throw new BackupProblem(
        `This backup of ${app} isn't in "${target}" anymore. Look at the list again.`,
      );
    }
    try {
      const from = { target, backup, version, ...(accepts && { accepts }) };
      return (await this.backups.restoreApp(from, step)).message;
    } catch (error) {
      if (!(error instanceof BackupDiffers)) throw error;
      throw new NeedsAgreement(error.difference, error.message);
    }
  }

  stop(target: string): Promise<void> {
    return this.backups.stop(target);
  }

  async list({
    item,
  }: Extract<Request, { kind: "list-backups" }>): Promise<ListedBackups> {
    const all = await this.backups.list({ item });
    return {
      targets: all.map(({ target, problem, backups }) => ({
        target,
        ...(problem && { problem: shorten(problem, 1000) }),
        backups: backups
          // All of them have to fit into one message.
          .slice(0, Math.floor(mostListed / Math.max(1, all.length)))
          .map(({ item: _, ...backup }) => ({
            ...backup,
            at: new Date(backup.at).toISOString(),
          })),
      })),
    };
  }

  async browse({
    target,
    backup,
    path,
  }: Extract<Request, { kind: "browse-backup" }>): Promise<BackupEntries> {
    const all = await this.backups.browse(target, backup, path);
    let bytes = 0;
    const entries = all
      // Longer names, or ones that are no text, can only be restored with their folder.
      .filter(({ name }) => name.length <= 1000 && name.isWellFormed())
      .slice(0, mostEntries)
      .map(({ changedAt, ...entry }) => ({
        ...entry,
        ...(changedAt && { changedAt: new Date(changedAt).toISOString() }),
      }))
      // Quotes and letters from other languages grow when the text goes into the sealed message.
      .filter((entry) => {
        bytes += Buffer.byteLength(JSON.stringify(JSON.stringify(entry)));
        return bytes < largestEntries;
      });
    return { entries, ...(entries.length < all.length && { isCut: true }) };
  }

  async listVmCopies({
    vm,
  }: Extract<Request, { kind: "list-vm-copies" }>): Promise<ListedVmCopies> {
    const { disk, to, copies } = await this.backups.listVmCopies(vm);
    return { disk, to, copies: copies.slice(0, mostVmCopies) };
  }

  async restoreVmCopy(
    request: Extract<Request, { kind: "restore-vm-copy" }>,
    step: Step,
  ): Promise<void> {
    const { vm, ...from } = request;
    await this.backups.restoreVmCopy(vm, from, step);
  }

  async seal(
    secrets: Extract<Request, { kind: "seal-backup" }>,
  ): Promise<SealedBackup> {
    const { publicKey, ...options } = this.options.seal();
    if (!publicKey) {
      throw new AgentProblem("This machine has no key for secrets.");
    }
    return await sealBackup({ ...options, publicKey }, secrets);
  }

  /** Ends what can go on later, and refuses everything new until the answer is called. */
  hold(): Promise<() => void> {
    return this.backups.hold();
  }

  /** What the newest commit has about backups. It's asked for all the time, so it's kept. */
  private async files(): Promise<BackupFiles> {
    const { repo, known } = this;
    const { machine } = this.options;
    const commit = await repo.head();
    if (!commit) return {};
    if (known?.commit === commit) return known.files;
    const textOf = (name: string) => repo.text(commit, `${machine}/${name}`);
    const files = {
      machineToml: await textOf(machineFile),
      secrets: await textOf(backupSecretsFile),
      rclone: await textOf(rcloneFile),
    };
    this.known = { commit, files };
    return files;
  }

  private async restoreMachine(
    target: string,
    step: Step,
  ): Promise<string | undefined> {
    const { apps } = await this.backups.restoreMachine(target, step);
    if (apps.length === 0) return "Every app is there already.";
    const missing = apps.flatMap(({ app, outcome, message }) =>
      outcome === "restored"
        ? []
        : `${app} ${outcomes[outcome]}.${outcome === "failed" && message ? ` ${message}` : ""}`,
    );
    if (missing.length > 0) throw new BackupProblem(missing.join(" "));
    return undefined;
  }

  private async watchDisks(signal: AbortSignal): Promise<void> {
    const { run, disksMs = 15_000 } = this.options;
    while (!signal.aborted) {
      this.disks = await readFreeDisks(run).catch((error: unknown) => {
        console.error("Couldn't look for disks:", error);
        return [];
      });
      this.tell();
      await sleep(disksMs, signal);
    }
  }

  private tell(): void {
    const state = this.current();
    if (!state) return;
    const { now: _, ...rest } = state;
    const said = JSON.stringify(rest);
    if (said === this.told) return;
    this.told = said;
    this.options.tell(state);
  }
}

export type MachineBackupsOptions = {
  run: Run;
  /** The folder of the agent. */
  root: string;
  /** The name of the folder of this machine in the config repo. */
  machine: string;
  makeBackups(files: () => Promise<BackupFiles>): Backups;
  /** What sealing needs. Without a public key, this machine has none. */
  seal(): Omit<SealOptions, "publicKey"> & { publicKey?: string };
  tell(state: BackupsState): void;
  /** In a container, a disk that the machine uses looks as if it were free. */
  seesDisks?: boolean;
  /** How often to look for disks that somebody has plugged in. */
  disksMs?: number;
};
