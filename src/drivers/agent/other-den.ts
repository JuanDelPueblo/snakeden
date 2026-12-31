import { createHash } from "node:crypto";
import { upperFirst } from "../../core/change-words.ts";
import type { Den } from "../../core/den.ts";
import { Problem } from "../../core/drivers.ts";
import type { OperationStep } from "../../core/types.ts";
import type { NewOperation } from "../../core/operations.ts";
import type { Job, RequestKind } from "../../agent/protocol.ts";
import type { Link } from "./link.ts";

const hour = 60 * 60_000;
/** The words for what another den may have asked for. Everything else is over at once. */
const words: Partial<
  Record<RequestKind, { action: string; title: (name: string) => string }>
> = {
  deploy: { action: "update", title: (name) => `Update ${name}` },
  "undo-app": {
    action: "undo",
    title: (name) => `Take ${name} back to an earlier state`,
  },
  "remove-app": { action: "remove", title: (name) => `Remove ${name}` },
  "restore-app": { action: "restore", title: (name) => `Restore ${name}` },
};

/** More than a person does. Otherwise a machine in wrong hands could fill the history. */
const mostInAnHour = 40;

/**
 * Shows what the other den does on a machine, while it runs and in the history, and what a machine has done
 * by itself. Each machine remembers its
 * last changes, so a den that was away finds out too.
 */
export function adoptJobs(
  link: Link,
  den: Pick<Den, "operations">,
  {
    role,
    isShared,
    now,
  }: { role: "main" | "home"; isShared: () => boolean; now: () => number },
): void {
  /** Those that this den has dealt with since its start. */
  const known = new Set<string>();
  /** When it has dealt with the last ones. */
  let taken: number[] = [];
  const from = role === "main" ? "the home den" : "the main den";
  link.listen((event) => {
    // The apps come next to the first report, and without them nobody knows their names.
    if (event === "lost" || !link.report || !link.apps || !link.isReady) return;
    for (const job of link.report.jobs) {
      const isByItself = job.kind === "make-space" && !job.den;
      if (!job.startedAt) continue;
      // It's over in a moment, and only worth a word when something is gone.
      if (isByItself && !job.note && job.status !== "failed") continue;
      if (!isByItself && (!isShared() || !job.den || job.den === role)) {
        continue;
      }
      if (known.has(job.id)) continue;
      taken = taken.filter((at) => now() - at < hour);
      // The machine still has it later on, unless it's busy with many more.
      if (taken.length >= mostInAnHour) return;
      const operation = describe(link, job);
      if (!operation) continue;
      const startedAt = link.moveDate(job.startedAt);
      const elsewhere = { id: idOf(job.id, startedAt, den), startedAt };
      const isTaken = () => {
        known.add(job.id);
        taken.push(now());
      };
      if (job.status !== "running") {
        isTaken();
        const { title, action, target } = operation;
        const steps: OperationStep[] = [];
        if (job.status === "failed" && job.recovery && job.step) {
          const { failedAt, status } = job.recovery;
          if (failedAt) steps.push({ title: failedAt, status: "failed" });
          steps.push({
            title: job.step,
            status: status === "succeeded" ? "succeeded" : "failed",
          });
        }
        den.operations.record(
          {
            ...{ ...elsewhere, title, action, target, status: job.status },
            ...(!isByItself && { from }),
            ...(isByItself &&
              job.note && {
                outcome: `Removed ${job.note} on ${link.name}, because its disk was almost full`,
              }),
            finishedAt: link.moveDate(job.endedAt ?? job.startedAt),
            ...(job.problem && { problem: job.problem }),
            ...(job.status === "failed" &&
              job.step &&
              job.recovery?.status === "succeeded" && { appRecovered: true }),
          },
          steps,
        );
        continue;
      }
      try {
        den.operations.start({ ...operation, elsewhere, from }, (progress) => {
          let last = job.step;
          if (last)
            progress.step(last, job.recovery && { recovery: job.recovery });
          return link.follow(job.id, {
            onStep(step, recovery) {
              if (step !== last || recovery)
                progress.step(step, recovery && { recovery });
              last = step;
            },
            limitMs: 6 * hour,
            late: `${link.name} still hasn't finished. Check it.`,
            awayMs: hour / 2,
          }).done;
        });
        isTaken();
      } catch (error) {
        // Something else is shown for the same thing. The end of this one still gets into the history.
        if (!(error instanceof Problem)) throw error;
      }
    }
  });
}

function describe(link: Link, job: Job): NewOperation | undefined {
  const machine = { id: link.id, name: link.name };
  const timeoutMs = hour;
  if (job.app) {
    const app = link.apps?.apps.find(({ id }) => id === job.app);
    const name = app?.about.name ?? job.app;
    const id = `${machine.id}/${job.app}`;
    if (job.kind === "run-job") {
      const own = app?.about.jobs.find(({ service }) => service === job.job);
      const what = `${own?.name ?? job.job} in ${name}`;
      return {
        ...{ title: `Run ${what}`, action: "run", timeoutMs },
        target: { kind: "automation", id: `${id}/${job.job}`, name: what },
      };
    }
    const found = job.action
      ? {
          action: job.action,
          title: (name: string) => `${upperFirst(job.action!)} ${name}`,
        }
      : words[job.kind];
    return (
      found && {
        ...{ title: found.title(name), action: found.action, timeoutMs },
        target: { kind: "app", id, name },
      }
    );
  }
  switch (job.kind) {
    case "apply-machine": {
      const name = `Git for ${machine.name}`;
      return {
        ...{ title: `Apply changes from ${name}`, action: "apply", timeoutMs },
        target: { kind: "config", id: `agent:${machine.id}`, name },
      };
    }
    case "restart":
      return {
        ...{ title: `Restart ${machine.name}`, action: "restart", timeoutMs },
        target: { kind: "machine", ...machine },
      };
    case "install-update":
      return {
        title: `Install the update on ${machine.name}`,
        ...{ action: "install-update", timeoutMs },
        target: { kind: "machine", ...machine },
      };
    case "download-update":
      return {
        title: `Download the update for ${machine.name}`,
        ...{ action: "download-update", timeoutMs },
        target: { kind: "machine", ...machine },
      };
    case "make-space":
      return {
        ...{ title: `Make space on ${machine.name}`, action: "make-space" },
        ...{ timeoutMs, target: { kind: "machine", ...machine } },
      };
    case "go-back":
    case "switch-system":
      return {
        title: `Go back to an older system on ${machine.name}`,
        ...{ action: "go-back", timeoutMs },
        target: { kind: "machine", ...machine },
      };
    case "resume-updates":
      return {
        title: `Resume the updates of ${machine.name}`,
        ...{ action: "resume-updates", timeoutMs },
        target: { kind: "machine", ...machine },
      };
    default:
      return undefined;
  }
}

/**
 * The history is in the order of the ids, so they begin with the time. What follows is the same each time,
 * so that a job is in the history once, although the clock of the machine may be another one by now.
 */
export function idOf(
  job: string,
  startedAt: string,
  { operations }: Pick<Den, "operations">,
): string {
  const rest = createHash("sha256").update(job).digest("hex");
  const ending = [
    ...[`7${rest.slice(0, 3)}`, `8${rest.slice(3, 6)}`, rest.slice(6, 18)],
  ].join("-");
  const time = Date.parse(startedAt).toString(16).padStart(12, "0");
  return (
    operations.findId(ending) ??
    `${time.slice(0, 8)}-${time.slice(8, 12)}-${ending}`
  );
}
