import { createHash } from "node:crypto";
import { upperFirst } from "../../core/change-words.ts";
import type { Den } from "../../core/den.ts";
import { Problem } from "../../core/drivers.ts";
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

/**
 * Shows what the other den does on a machine, while it runs and in the history. Each machine remembers its
 * last changes, so a den that was away finds out too.
 */
export function adoptJobs(link: Link, den: Den, role: "main" | "home"): void {
  /** Those that this den has dealt with since its start. */
  const known = new Set<string>();
  const from = role === "main" ? "the home den" : "the main den";
  link.listen((event) => {
    // The apps come next to the first report, and without them nobody knows their names.
    if (event === "lost" || !link.report || !link.apps || !link.isReady) return;
    for (const job of link.report.jobs) {
      if (!job.den || job.den === role || !job.startedAt) continue;
      if (known.has(job.id)) continue;
      const operation = describe(link, job);
      if (!operation) continue;
      const id = operationId(job.id, job.startedAt);
      if (job.status !== "running") {
        known.add(job.id);
        const { title, action, target } = operation;
        den.operations.record({
          ...{ id, title, action, target, from, status: job.status },
          startedAt: job.startedAt,
          finishedAt: job.endedAt ?? job.startedAt,
          ...(job.problem && { problem: job.problem }),
        });
        continue;
      }
      try {
        den.operations.start({ ...operation, id, from }, (progress) => {
          let last = job.step;
          if (last) progress.step(last);
          return link.follow(job.id, {
            onStep(step) {
              if (step !== last) progress.step(step);
              last = step;
            },
            limitMs: 6 * hour,
            late: `${link.name} still hasn't finished. Check it.`,
            awayMs: hour / 2,
          }).done;
        });
        known.add(job.id);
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

/** The same each time, so that a job is in the history once. The history is in the order of the ids. */
function operationId(job: string, startedAt: string): string {
  const time = Date.parse(startedAt).toString(16).padStart(12, "0");
  const rest = createHash("sha256").update(job).digest("hex");
  return [
    ...[time.slice(0, 8), time.slice(8, 12), `7${rest.slice(0, 3)}`],
    ...[`8${rest.slice(3, 6)}`, rest.slice(6, 18)],
  ].join("-");
}
