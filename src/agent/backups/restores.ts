import { existsSync, readdirSync } from "node:fs";
import { copyFile, mkdir, rename, rm } from "node:fs/promises";
import { basename, dirname, join, posix } from "node:path";
import type { Layout } from "../apps/layout.ts";
import type { AppEngine, AppResult } from "../apps/types.ts";
import type { Volumes } from "../apps/volumes.ts";
import type { Run } from "../run.ts";
import type { Step } from "../system.ts";
import { freeBytesOf, poolOf, spareBytesOf } from "./access.ts";
import {
  type BackupLayout,
  dataFolder,
  isSame,
  manifestFile,
  nameOf,
} from "./layout.ts";
import type { PutData } from "./put-data.ts";
import { type Backup, type Restic, TargetProblem } from "./restic.ts";
import { errorText } from "./runs.ts";
import { freeNameIn, openInside, realPathOf } from "./safe-place.ts";
import type { BackupState } from "./state.ts";
import { compare, type Manifest, parseManifest, survey } from "./survey.ts";
import {
  type BackupEntry,
  BackupProblem,
  type MachineRestore,
  type TestResult,
} from "./types.ts";

const gib = 1024 ** 3;
/** A test that restores more than this takes a small line for hours. */
const largestTest = 20 * gib;

export type RestoreOptions = {
  run: Run;
  apps: Layout;
  layout: BackupLayout;
  state: BackupState;
  volumes: Volumes;
  engine: Pick<AppEngine, "list">;
  putData: PutData;
  machineFiles: string[];
  isMounted: (path: string) => boolean;
};

/** Brings things back from an open repository. Nothing here ever writes over something. */
export class Restores {
  private readonly options: RestoreOptions;

  constructor(options: RestoreOptions) {
    this.options = options;
  }

  async browse(
    restic: Restic,
    backup: string,
    path: string,
  ): Promise<BackupEntry[]> {
    const folder = join("/", dataFolder, plain(path));
    const entries = await restic.entries(backup, folder);
    return entries.flatMap(({ path, type, name, size, mtime }) => {
      if (typeof path !== "string" || dirname(path) !== folder) return [];
      const kind =
        type === "file" ? "file" : type === "dir" ? "folder" : "other";
      return [
        {
          ...{ name: String(name), kind },
          ...(kind === "file" && { bytes: Number(size ?? 0) }),
          ...(typeof mtime === "string" && {
            changedAt: new Date(mtime).toISOString(),
          }),
        },
      ];
    });
  }

  /** Puts a file or folder next to where it was. */
  async files(
    restic: Restic,
    backup: string,
    path: string,
    step: Step,
  ): Promise<{ path: string }> {
    step("Looking at the backup");
    const { item } = await this.manifestOf(restic, backup);
    const inside = plain(path);
    let top: string;
    if (item.kind === "app") {
      if (!inside) {
        throw new BackupProblem(
          "Choose a file or a folder, or restore the whole app.",
        );
      }
      top = this.options.apps.app(item.app).data;
      if (!existsSync(top)) {
        throw new BackupProblem(
          "This app isn't here any more. Restore the whole app.",
        );
      }
    } else if (item.kind === "folder") {
      if (!inside && poolOf(item.path) === item.path) {
        throw new BackupProblem(
          "A whole pool has no place next to it. Choose a folder in it.",
        );
      }
      top = inside ? item.path : dirname(item.path);
      // Without its pool, everything would land on the disk of the system.
      if (!this.options.isMounted(poolOf(top)) || !existsSync(top)) {
        throw new BackupProblem(
          `${top} isn't there. Check that its pool is open.`,
        );
      }
    } else {
      throw new BackupProblem("Only files of apps and folders can come back.");
    }
    const source = join("/", dataFolder, inside);
    const name = basename(inside || nameOf(item));

    // The folder may be gone. Then the file goes to the last one on the way that is still there.
    const place = openInside(top, dirname(inside));
    const { halfRestored } = this.options.state.leftovers;
    const draft = `.restoring-${crypto.randomUUID()}`;
    const real = join(realPathOf(place), draft);
    const target = join(place.path, draft);
    this.options.state.updateLeftovers({
      halfRestored: [...halfRestored, real],
    });
    try {
      await requireSpace(restic, backup, source, place.path);
      await mkdir(target, { mode: 0o700 });
      const title = `Restoring ${name}`;
      step(title);
      await restic.restore(
        backup,
        dirname(source),
        [`/${basename(source)}`],
        target,
        (part) => step(`${title}, ${Math.floor(part * 100)} %`),
      );
      const restored = join(target, basename(source));
      if (!readdirSync(target).includes(basename(source))) {
        throw new BackupProblem(`The backup doesn't have ${path}.`);
      }
      const free = freeNameIn(place.path, name, new Date());
      await rename(restored, join(place.path, free));
      await this.options.volumes.sync(place.path);
      return { path: join(realPathOf(place), free) };
    } finally {
      await rm(target, { recursive: true, force: true });
      this.options.state.updateLeftovers({
        halfRestored: this.options.state.leftovers.halfRestored.filter(
          (one) => one !== real,
        ),
      });
      place.close();
    }
  }

  async app(
    restic: Restic,
    backup: string,
    version: "now" | "then",
    step: Step,
  ): Promise<AppResult> {
    step("Looking at the backup");
    const manifest = await this.manifestOf(restic, backup);
    const { item, app: about } = manifest;
    if (item.kind !== "app") throw new BackupProblem("That isn't an app.");
    const { app } = item;
    let commit = version === "then" ? about?.commit : undefined;
    if (!commit) {
      const reports = await this.options.engine.list();
      const report = reports.find(({ id }) => id === app);
      if (!report) {
        throw new BackupProblem(
          "Git doesn't have this app for this machine. Put its folder back there first.",
        );
      }
      if (!report.deployed) commit = report.changes?.commit;
    }
    return await this.withData(restic, backup, manifest, step, (data) =>
      this.options.putData(app, { data, ...(commit && { commit }) }, step),
    );
  }

  async machine(restic: Restic, step: Step): Promise<MachineRestore> {
    step("Looking at the backups");
    const backups = await restic.backups();
    const newest = (wanted: Backup["item"]) =>
      backups.find((one) => isSame(one.item, wanted) && !one.isIncomplete);
    const result: MachineRestore = { apps: [], files: [] };

    const own = newest({ kind: "machine" });
    if (own) result.files = await this.machineFiles(restic, own.id, step);

    const reports = await this.options.engine.list();
    const missing = reports
      .filter(({ deployed, changes }) => !deployed && changes)
      // The others are only healthy when it answers for them.
      .sort((a, b) => Number(isTraefik(b)) - Number(isTraefik(a)));
    for (const { id: app, changes } of missing) {
      const backup = newest({ kind: "app", app });
      if (!backup) {
        result.apps.push({ app, outcome: "no-backup" });
        continue;
      }
      const { at } = backup;
      const ownStep: Step = (title) => step(`${app}: ${title}`);
      try {
        const manifest = await this.manifestOf(restic, backup.id);
        const { commit } = changes!;
        await this.withData(restic, backup.id, manifest, ownStep, (data) =>
          this.options.putData(app, { data, commit }, ownStep),
        );
        result.apps.push({ app, outcome: "restored", at });
      } catch (error) {
        // Without the target, the others wouldn't work either.
        if (error instanceof TargetProblem && error.kind !== "other")
          throw error;
        const message = errorText(error);
        result.apps.push({ app, outcome: "failed", at, message });
      }
    }
    return result;
  }

  /** Restores one backup, compares it with what was there when it was made, and throws it away. */
  async test(restic: Restic, target: string, step: Step): Promise<TestResult> {
    step("Choosing a backup");
    const backups = (await restic.backups()).filter(
      ({ item, isIncomplete }) => item.kind !== "machine" && !isIncomplete,
    );
    const newest = backups.filter(
      ({ item }, i) => backups.findIndex((one) => isSame(one.item, item)) === i,
    );
    const last = this.options.state.target(target).test?.item;
    const others = newest.filter(({ item }) => !last || !isSame(item, last));
    const candidates = others.length > 0 ? others : newest;
    const chosen = candidates[Math.floor(Math.random() * candidates.length)];
    if (!chosen) throw new BackupProblem("There is nothing to test yet.");

    const { id: backup, item } = chosen;
    const result = { at: new Date().toISOString(), item, backup };
    const folder = join(this.options.layout.restored, `test-${Date.now()}`);
    const data = join(folder, dataFolder);
    try {
      const manifest = await this.manifestOf(restic, backup);
      const { content } = manifest;
      await this.options.volumes.create(data);
      const free = spareBytesOf(folder);
      const isWhole = content.bytes < free && content.bytes <= largestTest;
      const sample = content.sample.filter(
        ({ bytes }) => bytes < free / content.sample.length,
      );
      if (!isWhole && sample.length === 0) {
        throw new BackupProblem(
          "The disk of this machine has too little space to test a backup.",
        );
      }
      const title = `Restoring ${nameOf(item)} as a test`;
      step(title);
      await restic.restore(
        backup,
        "/",
        isWhole
          ? [`/${dataFolder}`]
          : sample.map(({ path }) => join("/", dataFolder, path)),
        folder,
        (part) => step(`${title}, ${Math.floor(part * 100)} %`),
      );
      step("Comparing it");
      const found = isWhole
        ? await survey(this.options.run, data, { sample: 0 })
        : undefined;
      const problem = await compare(
        isWhole ? content : { ...content, sample },
        data,
        found,
      );
      if (problem) return { ...result, succeeded: false, message: problem };
      const compared = isWhole
        ? `All ${content.files} files came back`
        : `${sample.length} of ${content.files} files were restored, because all of them would be too much`;
      return {
        ...{ ...result, succeeded: true },
        message: `${compared}, and ${sample.length} were compared by their content.`,
      };
    } catch (error) {
      // Only what restic says about its own data says something about the backup.
      if (!(error instanceof TargetProblem) || error.kind !== "other")
        throw error;
      return { ...result, succeeded: false, message: error.message };
    } finally {
      await this.removeStage(folder);
    }
  }

  /** Removes everything that an interruption has left. */
  async clear(): Promise<void> {
    const { layout, state } = this.options;
    if (existsSync(layout.restored)) {
      for (const name of readdirSync(layout.restored)) {
        await this.removeStage(join(layout.restored, name));
      }
    }
    for (const path of state.leftovers.halfRestored) {
      // The name is ours alone, so nothing else can be there.
      if (!basename(path).startsWith(".restoring-")) continue;
      await rm(path, { recursive: true, force: true });
    }
    state.updateLeftovers({ halfRestored: [] });
  }

  /** Restores the data of an app next to that of the others, and gives it on when all of it is right. */
  private async withData<T>(
    restic: Restic,
    backup: string,
    { content }: Manifest,
    step: Step,
    work: (data: string) => Promise<T>,
  ): Promise<T> {
    const { layout, volumes, run } = this.options;
    const folder = join(layout.restored, crypto.randomUUID());
    const data = join(folder, dataFolder);
    try {
      await volumes.create(data);
      await requireSpace(restic, backup, `/${dataFolder}`, folder);
      const title = "Restoring the data";
      step(title);
      await restic.restore(backup, "/", [`/${dataFolder}`], folder, (part) =>
        step(`${title}, ${Math.floor(part * 100)} %`),
      );
      step("Comparing the data");
      const found = await survey(run, data, { sample: 0 });
      const problem = await compare(content, data, found);
      if (problem) throw new BackupProblem(problem);
      return await work(data);
    } finally {
      await this.removeStage(folder);
    }
  }

  /** Puts files of the machine back that are missing. The ones that are there are newer. */
  private async machineFiles(
    restic: Restic,
    backup: string,
    step: Step,
  ): Promise<string[]> {
    const { layout, machineFiles } = this.options;
    const folder = join(layout.restored, crypto.randomUUID());
    step("Restoring what belongs to this machine");
    try {
      await mkdir(folder, { recursive: true, mode: 0o700 });
      await restic.restore(backup, "/", [`/${dataFolder}`], folder);
      const back: string[] = [];
      for (const file of machineFiles) {
        const [from, to] = [
          join(folder, dataFolder, file),
          join(layout.root, file),
        ];
        if (!existsSync(from) || existsSync(to)) continue;
        await mkdir(dirname(to), { recursive: true, mode: 0o700 });
        await copyFile(from, `${to}.tmp`);
        await rename(`${to}.tmp`, to);
        back.push(file);
      }
      return back;
    } finally {
      await this.removeStage(folder);
    }
  }

  private async manifestOf(restic: Restic, backup: string): Promise<Manifest> {
    const text = await restic.text(backup, `/${manifestFile}`);
    try {
      return parseManifest(JSON.parse(text));
    } catch {
      throw new BackupProblem("This backup wasn't made by SnakeDen.");
    }
  }

  private async removeStage(folder: string): Promise<void> {
    await this.options.volumes.remove(join(folder, dataFolder));
    await rm(folder, { recursive: true, force: true });
  }
}

async function requireSpace(
  restic: Restic,
  backup: string,
  path: string,
  folder: string,
): Promise<void> {
  const needed = await restic.sizeOf(backup, [path]);
  // Many small files take more than their size.
  if (needed * 1.1 + gib / 4 < freeBytesOf(folder)) return;
  throw new BackupProblem(
    `This needs ${Math.ceil(needed / 1e9)} GB, and the disk has less than that free.`,
  );
}

/** A path inside of a backup, without a slash at either end. */
function plain(path: string): string {
  const normal = posix.normalize(`/${path}`).replace(/\/$/, "").slice(1);
  if (path.split("/").includes("..") || path.includes("\0")) {
    throw new BackupProblem("That isn't a path in a backup.");
  }
  return normal;
}

const isTraefik = ({ changes }: { changes?: { images: { to?: string }[] } }) =>
  changes?.images.some(({ to }) => /(^|\/)traefik(:|@|$)/.test(to ?? "")) ??
  false;
