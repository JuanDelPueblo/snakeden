import { existsSync, readdirSync } from "node:fs";
import { copyFile, mkdir, rename, rm } from "node:fs/promises";
import { basename, dirname, join, posix } from "node:path";
import type { Layout } from "../apps/layout.ts";
import type { AppEngine, AppResult } from "../apps/types.ts";
import type { Volumes } from "../apps/volumes.ts";
import type { Run } from "../run.ts";
import { AgentProblem, type Step } from "../system.ts";
import { freeBytesOf, poolOf, spareBytesOf } from "./access.ts";
import {
  type BackupLayout,
  dataFolder,
  isSame,
  manifestFile,
  nameOf,
} from "./layout.ts";
import { byAge, type Restic, TargetProblem } from "./restic.ts";
import { errorText } from "./runs.ts";
import { copyInto, freeNameIn, openInside, realPathOf } from "./safe-place.ts";
import type { BackupState, HalfRestored } from "./state.ts";
import {
  compare,
  type Manifest,
  parseManifest,
  type Survey,
  survey,
} from "./survey.ts";
import {
  BackupDiffers,
  type BackupEntry,
  BackupProblem,
  type Item,
  type MachineRestore,
  type TestResult,
} from "./types.ts";

const gib = 1024 ** 3;
/** A test that restores more than this takes a small line for hours. */
const largestTest = 20 * gib;
const filesInTest = 20;

export type RestoreOptions = {
  run: Run;
  apps: Layout;
  layout: BackupLayout;
  state: BackupState;
  volumes: Volumes;
  engine: Pick<AppEngine, "list" | "restoreData">;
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
    const { item, content } = await this.manifestOf(restic, backup);
    const inside = plain(path);
    const { top, work } = this.placesFor(item, inside);
    const source = join("/", dataFolder, inside);
    const name = basename(inside || nameOf(item));
    let bytes = 0;
    let isThere = false;
    await restic.walk(backup, source, ({ size, type }) => {
      isThere = true;
      if (type === "file") bytes += Number(size ?? 0);
    });
    if (!isThere) throw new BackupProblem(`The backup doesn't have ${path}.`);

    /**
     * Whoever writes to the place of the original could move folders there while root fills them. So it's
     * put together where only root can go, and moved from there.
     */
    const stage = { top: work, inside: "", name: draftName() };
    const folder = join(work, stage.name);
    this.remember(stage);
    // The folder may be gone. Then it goes to the last one on the way that is still there.
    const place = openInside(top, dirname(inside));
    const draft = { top, inside: place.inside, name: draftName() };
    try {
      await mkdir(folder, { recursive: true, mode: 0o700 });
      const needed = Math.min(bytes, content.diskBytes);
      requireSpace(needed, folder);
      const title = `Restoring ${name}`;
      step(title);
      await restic.restore(
        backup,
        dirname(source),
        [`/${basename(source)}`],
        folder,
        (part) => step(`${title}, ${Math.floor(part * 100)} %`),
      );
      const restored = join(folder, basename(source));
      const free = () => freeNameIn(place.path, name, new Date());
      let final = free();
      try {
        await rename(restored, join(place.path, final));
      } catch (error) {
        if ((error as { code?: string }).code !== "EXDEV") throw error;
        // Each app has a volume of its own, and nothing can be moved from one to another.
        if (item.kind === "folder") requireSpace(needed, place.path);
        this.remember(draft);
        step(`Moving ${name} to its place`);
        await copyInto(restored, place, draft.name);
        final = free();
        await rename(join(place.path, draft.name), join(place.path, final));
      }
      await this.options.volumes.sync(place.path);
      return { path: join(realPathOf(place), final) };
    } finally {
      place.close();
      for (const one of [stage, draft]) await this.removeDraft(one);
    }
  }

  /** Where the original is, and a place on the same disk where nobody but root can go. */
  private placesFor(item: Item, inside: string): { top: string; work: string } {
    if (item.kind === "app") {
      if (!inside) {
        throw new BackupProblem(
          "Choose a file or a folder, or restore the whole app.",
        );
      }
      const top = this.options.apps.app(item.app).data;
      if (!existsSync(top)) {
        throw new BackupProblem(
          "This app isn't here anymore. Restore the whole app.",
        );
      }
      return { top, work: this.options.layout.restored };
    }
    if (item.kind === "machine") {
      throw new BackupProblem("Only files of apps and folders can come back.");
    }
    const pool = poolOf(item.path);
    if (!inside && pool === item.path) {
      throw new BackupProblem(
        "A whole pool has no place next to it. Choose a folder in it.",
      );
    }
    const top = inside ? item.path : dirname(item.path);
    // Without its pool, everything would land on the disk of the system.
    if (!this.options.isMounted(pool) || !existsSync(top)) {
      throw new BackupProblem(
        `${top} isn't there. Check that its pool is open.`,
      );
    }
    return { top, work: pool };
  }

  async app(
    restic: Restic,
    backup: string,
    options: { version: "now" | "then"; accepts?: string },
    step: Step,
  ): Promise<AppResult> {
    step("Looking at the backup");
    const manifest = await this.manifestOf(restic, backup);
    const { item, app: about } = manifest;
    if (item.kind !== "app") throw new BackupProblem("That isn't an app.");
    const { app } = item;
    let commit = options.version === "then" ? about?.commit : undefined;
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
    const all = await restic.backups();
    const isIncomplete = all.some(
      ({ id, isIncomplete }) => id === backup && isIncomplete,
    );
    const { accepts } = options;
    const target = { app, ...(commit && { commit }) };
    return await this.putBack(
      restic,
      backup,
      { ...target, manifest, isIncomplete, ...(accepts && { accepts }) },
      step,
    );
  }

  async machine(restic: Restic, step: Step): Promise<MachineRestore> {
    step("Looking at the backups");
    const backups = byAge(await restic.backups());
    const newest = (wanted: Item) => {
      const own = backups.filter(({ item }) => isSame(item, wanted));
      return own.find((one) => !one.isIncomplete) ?? own[0];
    };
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
      const { at, id, isIncomplete } = backup;
      const ownStep: Step = (title) => step(`${app}: ${title}`);
      try {
        const manifest = await this.manifestOf(restic, id);
        const { commit } = changes!;
        const target = { app, commit, manifest, isIncomplete };
        await this.putBack(restic, id, target, ownStep);
        result.apps.push({ app, outcome: "restored", at });
      } catch (error) {
        // Without the target, the others wouldn't work either.
        if (error instanceof TargetProblem && error.kind !== "other")
          throw error;
        const outcome =
          error instanceof BackupDiffers ? "incomplete" : "failed";
        result.apps.push({ app, outcome, at, message: errorText(error) });
      }
    }
    return result;
  }

  /** Restores one backup, compares it with what was there when it was made, and throws it away. */
  async test(restic: Restic, target: string, step: Step): Promise<TestResult> {
    step("Choosing a backup");
    const backups = byAge(await restic.backups()).filter(
      ({ item, isIncomplete }) => item.kind !== "machine" && !isIncomplete,
    );
    const newest = backups.filter(
      ({ item }, i) => backups.findIndex((one) => isSame(one.item, item)) === i,
    );
    const last = this.options.state.target(target).test?.item;
    const others = newest.filter(({ item }) => !last || !isSame(item, last));
    const candidates = others.length > 0 ? others : newest;
    const chosen = candidates[Math.floor(Math.random() * candidates.length)];
    if (!chosen) throw new BackupProblem("No backup to test yet.");

    const { id: backup, item } = chosen;
    const result = { at: new Date().toISOString(), item, backup };
    const folder = join(this.options.layout.restored, `test-${Date.now()}`);
    const data = join(folder, dataFolder);
    try {
      const { content } = await this.manifestOf(restic, backup);
      await this.options.volumes.create(data);
      const free = Math.min(spareBytesOf(folder), largestTest);
      const isWhole = content.diskBytes <= free;
      const title = `Restoring ${nameOf(item)} as a test`;
      step(title);
      const paths = isWhole
        ? [`/${dataFolder}`]
        : await chooseFiles(restic, backup, free);
      if (paths.length === 0) {
        throw new BackupProblem(
          "The disk of this machine has too little space for that.",
        );
      }
      // Restic reads everything again that it has written, and compares its content.
      await restic.restore(backup, "/", paths, folder, (part) =>
        step(`${title}, ${Math.floor(part * 100)} %`),
      );
      step("Comparing it");
      const { problem, ...found } = await survey(this.options.run, data);
      if (problem) throw new BackupProblem(problem);
      const difference = isWhole
        ? compare(content, found)
        : found.files !== paths.length
          ? `Only ${found.files} of the ${paths.length} files in the sample came back.`
          : undefined;
      if (difference) throw new BackupProblem(difference);
      const message = isWhole
        ? `All ${content.files} files came back.`
        : `${paths.length} of ${content.files} files came back. All of them would be too much for a test.`;
      return { ...result, succeeded: true, message };
    } catch (error) {
      // Without a connection, this says nothing about the backup.
      if (error instanceof TargetProblem && error.kind !== "other") throw error;
      if (!(error instanceof AgentProblem)) throw error;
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
    for (const one of state.halfRestored) await this.removeDraft(one);
  }

  /** So that it can be removed after a kill. */
  private remember(draft: HalfRestored): void {
    const { state } = this.options;
    state.halfRestored = [...state.halfRestored, draft];
  }

  private async removeDraft({ top, inside, name }: HalfRestored) {
    const { run, state } = this.options;
    if (!state.halfRestored.some((one) => one.name === name)) return;
    if (existsSync(top)) {
      const place = openInside(top, inside);
      try {
        // Unlike a function here, this program is sure to follow no link while somebody else moves things.
        const command = ["rm", "--recursive", "--force", "--one-file-system"];
        await run([...command, "--", join(place.path, name)], {
          timeoutMs: 3_600_000,
        });
      } finally {
        place.close();
      }
    }
    state.halfRestored = state.halfRestored.filter((one) => one.name !== name);
  }

  /**
   * Restores the data of an app next to that of the others, and gives it to the engine when all of it is
   * right. Whatever speaks against it is said before anything is changed or downloaded.
   */
  private async putBack(
    restic: Restic,
    backup: string,
    what: {
      app: string;
      commit?: string;
      manifest: Manifest;
      isIncomplete: boolean;
      accepts?: string;
    },
    step: Step,
  ): Promise<AppResult> {
    const { layout, volumes, run, apps, engine } = this.options;
    const { app, commit, manifest, isIncomplete, accepts } = what;
    await volumes.requireWhole(apps.app(app).data);
    const content = await contentOf(restic, backup);
    const difference =
      compare(manifest.content, content) ??
      (isIncomplete ? "This backup isn't complete." : undefined);
    if (difference && difference !== accepts) {
      throw new BackupDiffers(difference);
    }
    const folder = join(layout.restored, crypto.randomUUID());
    const data = join(folder, dataFolder);
    try {
      await volumes.create(data);
      requireSpace(Math.min(content.bytes, manifest.content.diskBytes), folder);
      const title = "Restoring the data";
      step(title);
      await restic.restore(backup, "/", [`/${dataFolder}`], folder, (part) =>
        step(`${title}, ${Math.floor(part * 100)} %`),
      );
      step("Comparing the data");
      const { problem, ...found } = await survey(run, data);
      const wrong = problem ?? compare(content, found);
      if (wrong) throw new BackupProblem(wrong);
      // On a new machine, no app has made it yet.
      await mkdir(dirname(apps.app(app).data), {
        ...{ recursive: true, mode: 0o700 },
      });
      const input = { data, ...(commit && { commit }) };
      return await engine.restoreData(app, input, step);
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

const draftName = () => `.restoring-${crypto.randomUUID()}`;

/** What is in a backup, by its own list. */
async function contentOf(restic: Restic, backup: string): Promise<Survey> {
  const found = { files: 0, folders: 0, others: 0, bytes: 0 };
  const top = `/${dataFolder}`;
  await restic.walk(backup, top, ({ type, path, size }) => {
    if (path === top) return;
    if (type === "dir") found.folders++;
    else if (type !== "file") found.others++;
    else {
      found.files++;
      found.bytes += Number(size ?? 0);
    }
  });
  return found;
}

/** Some files by chance that fit into this much space together. */
async function chooseFiles(
  restic: Restic,
  backup: string,
  free: number,
): Promise<string[]> {
  const chosen: string[] = [];
  let seen = 0;
  await restic.walk(backup, `/${dataFolder}`, ({ type, path, size }) => {
    if (type !== "file" || typeof path !== "string") return;
    // JSON has a sign in the place of what isn't text, and then nobody finds the file by its name.
    if (path.includes("\ufffd") || Number(size ?? 0) > free / filesInTest)
      return;
    // Each one gets the same chance, however many there are.
    const place = Math.floor(Math.random() * ++seen);
    if (chosen.length < filesInTest) chosen.push(path);
    else if (place < filesInTest) chosen[place] = path;
  });
  return chosen;
}

function requireSpace(needed: number, folder: string): void {
  // Many small files take more than their size.
  if (needed * 1.1 + gib / 4 < freeBytesOf(folder)) return;
  throw new BackupProblem(
    `The files need ${Math.ceil(needed / 1e9)} GB, and the disk has less than that free.`,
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
