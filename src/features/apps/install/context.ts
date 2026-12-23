import type { Den } from "../../../core/den.ts";
import { Problem, type Progress } from "../../../core/drivers.ts";
import type { App, Operation } from "../../../core/types.ts";
import type { AppRecord, Records } from "./records.ts";

/** Resolves to the status that an address answers with, or to undefined when nothing answers. */
export type Ask = (url: string) => Promise<number | undefined>;

export type Context = {
  den: Den;
  records: Records;
  ask: Ask;
  /** How long an address may take to answer, and how long to wait between two tries. */
  patience: { forMs: number; everyMs: number };
};

const timeoutMs = 60 * 60_000;

/** Runs a change of an app, which doesn't have to exist. */
export function startFor(
  { den, records }: Context,
  app: { id: string; title: string },
  words: { title: string; action: string },
  run: (progress: Progress) => Promise<void>,
): Operation {
  return den.operations.start(
    {
      title: words.title.replace(/\s+/g, " "),
      action: words.action,
      target: { kind: "app", id: app.id, name: app.title },
      timeoutMs,
    },
    (progress) => records.during(app.id, () => run(progress)),
  );
}

/** These changes of a machine stop what runs on it, or take it away. */
const stopsMachine = ["restart", "install-updates", "remove"];

/**
 * Refuses while another change of this app runs, or one of its machine that would cut this one off. Asked
 * before anything is written down for a new change.
 */
export function refuseBusy({ den }: Context, id: string): void {
  const [machineId] = id.split("/", 1);
  const other = den.state
    .read()
    .operations.find(
      ({ status, target, action }) =>
        status === "running" &&
        ((target.kind === "app" && target.id === id) ||
          (target.kind === "machine" &&
            target.id === machineId &&
            stopsMachine.includes(action))),
    );
  if (other) {
    throw new Problem(
      `"${other.title}" is still running. Try again when it's done.`,
      409,
    );
  }
}

/** Refuses while config is applied, because that can start an app again that was just taken down. */
export function refuseDuringConfig({ den }: Context): void {
  const other = den.state
    .read()
    .operations.find(
      ({ status, target }) => status === "running" && target.kind === "config",
    );
  if (other) {
    throw new Problem(
      `"${other.title}" is still running and could start the app again. Try again when it's done.`,
      409,
    );
  }
}

/** Asked again right before something is taken down, because a system can say so only then. */
export function refuseNeeded(
  { den }: Context,
  { id, title }: { id: string; title: string },
): void {
  if (!den.state.isNeeded(id)) return;
  throw new Problem(
    `${title} can't be stopped here, because SnakeDen or other apps need it.`,
    409,
  );
}

export function needRecord({ records }: Context, id: string): AppRecord {
  const record = records.get(id);
  if (!record) throw new Problem("There's nothing left of this app.", 404);
  return record;
}

/** The app as it is now. It may be missing while it is made or removed. */
export const findApp = ({ den }: Context, id: string): App | undefined =>
  den.state.find("apps", id)?.entry;

/** Gives the steps of a driver the words of an install, and leaves out the one that is there already. */
export function startSteps(progress: Progress, title: string): Progress {
  progress.step(`Starting ${title}`);
  return {
    step(own, options) {
      if (/^starting/i.test(own) && !options?.restartsDen) return;
      progress.step(
        /health/i.test(own) ? "Checking that it's healthy" : own,
        options,
      );
    },
  };
}

export const oneLine = (text: string): string => text.replace(/\s+/g, " ");
