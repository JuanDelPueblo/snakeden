import { existsSync } from "node:fs";
import { mkdir, rename } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Layout } from "../apps/layout.ts";
import type { Snapshots } from "../apps/snapshots.ts";
import type { AppStates } from "../apps/state.ts";
import type { AppEngine, AppResult } from "../apps/types.ts";
import type { Volumes } from "../apps/volumes.ts";
import type { Step } from "../system.ts";
import type { BackupState } from "./state.ts";
import { BackupProblem } from "./types.ts";

/**
 * Puts other data in the place of the data of an app, as one change that can be undone: stops the app,
 * takes a snapshot, swaps the data, starts it, and goes back when it doesn't work then. An app that isn't
 * deployed gets deployed with this data.
 */
export type PutData = (
  app: string,
  input: {
    /** A volume on the same disk as the data of the apps. It belongs to the engine from now on. */
    data: string;
    /** The version to run with it. Missing for the one that runs now. */
    commit?: string;
  },
  step?: Step,
) => Promise<AppResult>;

/**
 * Does that with what the engine can do today: the new data becomes a snapshot of the app, and the engine
 * goes back to it. The version stays as it is.
 */
export const putDataAsSnapshot =
  (options: {
    engine: Pick<AppEngine, "deploy" | "undo">;
    layout: Layout;
    states: AppStates;
    snapshots: Snapshots;
    volumes: Volumes;
    state: BackupState;
  }): PutData =>
  async (app, { data, commit }, step) => {
    const { engine, layout, states, snapshots, volumes, state } = options;
    const { deployed, change } = states.read(app);
    if (change) {
      throw new BackupProblem(
        "This app is still busy with another change. Try again when it's done.",
      );
    }
    if (!deployed) {
      if (!commit) throw new BackupProblem("Git doesn't have this app now.");
      const { data: place } = layout.app(app);
      const aside = join(layout.removed, `${app}-${Date.now()}`);
      await mkdir(dirname(place), { recursive: true, mode: 0o700 });
      if (existsSync(place)) {
        // Nobody has asked for it, but it could still be the only copy of something.
        await mkdir(layout.removed, { recursive: true, mode: 0o700 });
        await rename(place, aside);
      }
      await rename(data, place);
      await volumes.sync(layout.root);
      try {
        return await engine.deploy(app, commit, {}, step);
      } catch (error) {
        // Whoever tries again brings the data again, and the disk could fill up with copies.
        const { deployed, change } = states.read(app);
        if (!deployed && !change && existsSync(place)) {
          await rename(place, data);
          if (existsSync(aside)) await rename(aside, place);
        }
        throw error;
      }
    }
    if (commit && commit !== deployed.commit) {
      throw new BackupProblem(
        "The version that belongs to this backup isn't the one that runs. Install that version first, or restore the backup with the version of now.",
      );
    }

    const id = `restored-${Date.now()}`;
    const { borrowed } = state.leftovers;
    state.updateLeftovers({ borrowed: [...borrowed, `${app}/${id}`] });
    try {
      const at = new Date().toISOString();
      await snapshots.take(app, { id, at, before: "undo", version: deployed });
      const place = join(dirname(snapshots.contents(app, id).folder), "data");
      await volumes.remove(place);
      await rename(data, place);
      await volumes.sync(layout.root);
      return await engine.undo(app, id, step);
    } finally {
      await snapshots.remove(app, id);
      state.updateLeftovers({
        borrowed: state.leftovers.borrowed.filter(
          (one) => one !== `${app}/${id}`,
        ),
      });
    }
  };
