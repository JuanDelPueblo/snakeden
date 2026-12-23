import { existsSync, readdirSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { object, oneOf, optional, text } from "../shape.ts";
import { readJson, writeSafely } from "../store.ts";
import type { Layout } from "./layout.ts";
import { parseVersion } from "./state.ts";
import { AppProblem } from "./types.ts";
import type { Volumes } from "./volumes.ts";

/** Snapshots outlive updates of the agent, so whatever gets added here must be optional. */
const parseSnapshot = object({
  id: text(100),
  at: text(100),
  before: oneOf("deploy", "undo", "restore"),
  /** Missing when nothing was deployed. */
  version: optional(parseVersion),
});
export type Snapshot = ReturnType<typeof parseSnapshot>;

/** It's written last and deleted first, so a snapshot that has it is complete. */
const recordFile = "snapshot.json";

/**
 * Everything of an app at one moment: its data, its files from Git and its secrets. So there is one way
 * back for everything, whether an update has failed or somebody has changed their mind.
 */
export class Snapshots {
  private readonly layout: Layout;
  private readonly volumes: Volumes;

  constructor(layout: Layout, volumes: Volumes) {
    this.layout = layout;
    this.volumes = volumes;
  }

  /** Only while the app is stopped. */
  async take(app: string, snapshot: Snapshot): Promise<void> {
    const paths = this.layout.app(app);
    const target = this.folder(app, snapshot.id);
    await mkdir(target, { recursive: true, mode: 0o700 });
    for (const [name, from] of [
      ["folder", paths.folder],
      ["secrets", paths.secrets],
      ["data", paths.data],
    ] as const) {
      if (!existsSync(from)) continue;
      await this.volumes.copy(from, join(target, name), { readOnly: true });
    }
    await this.volumes.sync(target);
    writeSafely(join(target, recordFile), JSON.stringify(snapshot));
    // Everything that follows relies on it.
    this.require(app, snapshot.id);
  }

  /**
   * Puts everything back as it was. Whatever is there now is gone afterwards. After a kill, it can start
   * again from the beginning.
   */
  async restore(app: string, id: string): Promise<void> {
    this.require(app, id);
    const paths = this.layout.app(app);
    const source = this.folder(app, id);
    for (const [name, target] of [
      ["data", paths.data],
      ["folder", paths.folder],
      ["secrets", paths.secrets],
    ] as const) {
      // The space for the copy may only be there when the old data is gone.
      await this.volumes.remove(target);
      if (!existsSync(join(source, name))) continue;
      await this.volumes.copy(join(source, name), target);
    }
    await this.volumes.sync(this.layout.root);
  }

  /** The files and secrets of a snapshot, to look at them before it is used. */
  contents(app: string, id: string): { folder: string; secrets: string } {
    const source = this.folder(app, id);
    return { folder: join(source, "folder"), secrets: join(source, "secrets") };
  }

  require(app: string, id: string): Snapshot {
    const snapshot = this.read(app, id);
    if (!snapshot) throw new AppProblem("This snapshot isn't there any more.");
    return snapshot;
  }

  /** Newest first. */
  list(app: string): Snapshot[] {
    return this.ids(app)
      .flatMap((id) => this.read(app, id) ?? [])
      .sort((a, b) => b.at.localeCompare(a.at));
  }

  async remove(app: string, id: string): Promise<void> {
    const target = this.folder(app, id);
    await rm(join(target, recordFile), { force: true });
    await this.volumes.remove(join(target, "data"));
    await rm(target, { recursive: true, force: true });
  }

  /**
   * Removes incomplete ones and those that are too many or too old. The newest always stays, because it's
   * the last state that is known to have worked. One whose record can't be read stays too: nobody can
   * tell what is in it.
   */
  async prune(app: string, keep: { count: number; days: number }) {
    const complete = this.list(app);
    const oldest = Date.now() - keep.days * 24 * 3_600_000;
    const kept = complete.filter(
      ({ at }, i) => i === 0 || (i < keep.count && Date.parse(at) >= oldest),
    );
    for (const id of this.ids(app)) {
      const isComplete = existsSync(join(this.folder(app, id), recordFile));
      const isOld =
        complete.some((one) => one.id === id) &&
        !kept.some((one) => one.id === id);
      if (!isComplete || isOld) await this.remove(app, id);
    }
  }

  async removeAll(app: string): Promise<void> {
    for (const id of this.ids(app)) await this.remove(app, id);
    const { snapshots } = this.layout.app(app);
    await rm(snapshots, { recursive: true, force: true });
  }

  private ids(app: string): string[] {
    const { snapshots } = this.layout.app(app);
    return existsSync(snapshots) ? readdirSync(snapshots).filter(isId) : [];
  }

  private read(app: string, id: string): Snapshot | undefined {
    return readJson(join(this.folder(app, id), recordFile), parseSnapshot);
  }

  private folder(app: string, id: string): string {
    if (!isId(id)) throw new AppProblem("That isn't a snapshot.");
    return join(this.layout.app(app).snapshots, id);
  }
}

const isId = (id: string) => /^[a-z0-9-]{1,60}$/.test(id);
