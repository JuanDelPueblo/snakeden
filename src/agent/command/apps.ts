import type { AppNeeds } from "../local.ts";
import type { LocalState } from "../local.ts";
import type { AppsState, Job, ReportedApp, Request } from "../protocol.ts";
import { AgentProblem } from "../system.ts";
import type { Client } from "./client.ts";
import { sizeWords, table, timeWords } from "./table.ts";

/** Where a command says something. `error` is for what isn't part of the answer. */
export type Terminal = {
  out(text: string): void;
  error(text: string): void;
};
export type Options = { client: Client; terminal: Terminal; json: boolean };

const stateWords: Record<ReportedApp["state"], string> = {
  running: "Running",
  starting: "Starting",
  stopped: "Stopped",
  partial: "Partly running",
  unhealthy: "Unhealthy",
  missing: "Not installed",
  unknown: "Unknown",
};

export async function showApps({
  client,
  terminal,
  json,
}: Options): Promise<number> {
  const { apps } = await client.requireState();
  // Docker may not answer, and the rest is still worth showing.
  const usage = await client
    .usage()
    .catch((): Record<string, AppNeeds> => ({}));
  if (json) {
    const all = apps.apps.map((app) => ({ ...app, usage: usage[app.id] }));
    terminal.out(JSON.stringify({ ...apps, apps: all }));
    return 0;
  }
  if (apps.problem) terminal.error(apps.problem);
  if (apps.apps.length === 0) {
    terminal.out("This machine has no apps.");
    return 0;
  }
  const rows = apps.apps.map((app) => [
    app.id,
    app.busy ? app.busy.step || "Changing" : stateWords[app.state],
    versionOf(app),
    usage[app.id] ? sizeWords(usage[app.id]!.memoryBytes) : "",
    app.data ? sizeWords(app.data.bytes) : "",
    noteOf(app),
  ]);
  terminal.out(
    table([["APP", "STATE", "VERSION", "MEMORY", "DATA", ""], ...rows]),
  );
  const problems = apps.apps.flatMap(({ id, problem }) =>
    problem ? [`${id}: ${problem}`] : [],
  );
  if (problems.length > 0) terminal.out(`\n${problems.join("\n")}`);
  return 0;
}

const versionOf = ({ services }: ReportedApp) =>
  services.find(({ role }) => role === "service")?.version ??
  services[0]?.version ??
  "";

function noteOf(app: ReportedApp): string {
  if (app.goneFromGit) return "Not in Git";
  if (app.state === "missing") return "";
  return app.changes ? "Update in Git" : "";
}

/** The first line of `snakeden status` about apps. */
export function countStates({ apps }: AppsState): string {
  const counts = Map.groupBy(apps, ({ state }) => state);
  const parts = [...counts].map(
    ([state, all]) => `${all.length} ${stateWords[state].toLowerCase()}`,
  );
  return parts.length > 0 ? parts.join(", ") : "none";
}

function findApp({ apps }: AppsState, name: string): ReportedApp {
  const app = apps.find(({ id }) => id === name);
  if (app) return app;
  throw new AgentProblem(
    `This machine has no app called ${name}. "snakeden apps" lists them.`,
  );
}

/** Sends a request, shows its steps, and says how it ended. */
export async function carryOut(
  { client, terminal, json }: Options,
  request: Request,
  done: string,
  /** Whether a failure is no end, because something else follows. */
  goesOn: (job: Job) => boolean = () => false,
): Promise<number> {
  let step: string | undefined;
  const job = await client.request(request, (job: Job) => {
    if (json || !job.step || job.step === step) return;
    step = job.step;
    terminal.error(step);
  });
  const isDone = job.status === "succeeded";
  if (!isDone && goesOn(job)) return 1;
  if (json) terminal.out(JSON.stringify(job));
  else if (isDone) terminal.out([done, job.note].filter(Boolean).join(" "));
  else
    terminal.error(
      job.problem ??
        "Something unexpected went wrong. The log of the machine has the details.",
    );
  return isDone ? 0 : 1;
}

export async function changeApp(
  options: Options,
  action: "start" | "stop" | "restart",
  name: string,
): Promise<number> {
  const { apps } = await options.client.requireState();
  const { id: app } = findApp(apps, name);
  const done = {
    start: `${app} runs.`,
    stop: `${app} is stopped, and stays so.`,
    restart: `${app} runs again.`,
  };
  return await carryOut(
    options,
    { kind: "app-action", app, action },
    done[action],
  );
}

/** Asks Git, and answers with what it has now. */
export async function askGit(
  { client }: Options,
  { looksAtMachine = false } = {},
): Promise<LocalState> {
  const { status, problem } = await client.request({
    kind: "check-apps",
    ...(looksAtMachine && { looksAtMachine }),
  });
  if (status !== "succeeded") {
    throw new AgentProblem(problem ?? "The config repo can't be read.");
  }
  return await client.requireState();
}

export async function checkGit(options: Options): Promise<number> {
  const { terminal, json } = options;
  const { apps: state, machine } = await askGit(options);
  const own = machine.look?.changes.length ?? 0;
  if (json) {
    terminal.out(JSON.stringify(state));
    return 0;
  }
  const changed = state.apps.filter(
    ({ changes, goneFromGit }) => changes || goneFromGit,
  );
  if (changed.length === 0 && own === 0) {
    terminal.out("Everything runs as Git has it.");
    return 0;
  }
  const parts = changed.map((app) => describeChanges(app));
  if (own > 0) {
    const what = own === 1 ? "1 change" : `${own} changes`;
    parts.unshift(
      `Git has ${what} for the machine itself. "snakeden machine" shows them.`,
    );
  }
  terminal.out(parts.join("\n\n"));
  return 0;
}

function describeChanges({ id, changes, goneFromGit, state }: ReportedApp) {
  if (goneFromGit || !changes) return `${id}\n  Git doesn't have it anymore.`;
  const { images, files, problems, failedBefore } = changes;
  const lines = [
    ...(state === "missing" ? ["Not installed yet."] : []),
    ...images.map(({ service, from, to }) =>
      from && to
        ? `${service}: ${from} -> ${to}`
        : to
          ? `${service}: ${to} (new)`
          : `${service}: goes away`,
    ),
    ...files.map(({ path, kind }) => `${path} ${kind}`),
    ...problems.map((problem) => `Problem: ${problem}`),
    ...(failedBefore
      ? [`Tried ${timeWords(failedBefore.at)}. ${failedBefore.message}`]
      : []),
  ];
  return [id, ...lines.map((line) => `  ${line}`)].join("\n");
}

/** Installs what Git has, for a new app too. */
export async function updateApp(
  options: Options,
  name: string,
): Promise<number> {
  const { terminal, json } = options;
  const {
    id: app,
    changes,
    ...rest
  } = findApp((await askGit(options)).apps, name);
  if (!changes) {
    const says = rest.goneFromGit
      ? `Git doesn't have ${app} anymore.`
      : `${app} is up to date.`;
    if (json) terminal.out(JSON.stringify({ status: "succeeded", note: says }));
    else terminal.out(says);
    return rest.goneFromGit ? 1 : 0;
  }
  if (!json) {
    terminal.error(describeChanges({ id: app, changes, ...rest }));
  }
  const { commit, id: seen } = changes;
  return await carryOut(
    options,
    { kind: "deploy", app, commit, seen },
    `${app} is updated.`,
  );
}

/** Goes back to an earlier state, or lists those that are there. */
export async function undoApp(
  options: Options,
  name: string,
  snapshot?: string,
): Promise<number> {
  const { client, terminal, json } = options;
  const app = findApp((await client.requireState()).apps, name);
  if (snapshot) {
    if (!app.deployed) {
      throw new AgentProblem(`${app.id} isn't installed on this machine.`);
    }
    if (!app.snapshots.some(({ id }) => id === snapshot)) {
      throw new AgentProblem(
        `${app.id} has no earlier state called ${snapshot}. "snakeden undo ${app.id}" lists them.`,
      );
    }
    return await carryOut(
      options,
      {
        ...{ kind: "undo-app", app: app.id, snapshot },
        seen: app.deployed.folder,
      },
      `${app.id} is back as it was then.`,
    );
  }
  if (json) terminal.out(JSON.stringify(app.snapshots));
  else if (app.snapshots.length === 0) {
    terminal.out(`${app.id} has no earlier state to go back to.`);
  } else {
    const rows = app.snapshots.map(({ id, at, images }) => [
      id,
      timeWords(at),
      images.map(({ image }) => nameOf(image)).join(", "),
    ]);
    terminal.out(table([["ID", "FROM", "VERSION"], ...rows]));
    terminal.out(
      `\nTo go back: snakeden undo ${app.id} <id>. Everything that the app has saved since then is taken back too.`,
    );
  }
  return 0;
}

/** The part of an image that says something to a person. */
const nameOf = (image: string) =>
  image.split("@")[0]!.split("/").at(-1) ?? image;

export async function showJobs({
  client,
  terminal,
  json,
}: Options): Promise<number> {
  const { apps } = await client.requireState();
  const jobs = apps.apps.flatMap((app) =>
    app.about.jobs.map(({ name, service, schedule, source, isOff }) => ({
      ...{ app: app.id, job: service, name, schedule, source, off: isOff },
      nextRunAt: apps.nextRuns.find(
        (one) => one.app === app.id && one.job === service,
      )?.at,
      lastRun: app.history.find(
        ({ action, job }) => action === "job" && job === service,
      ),
    })),
  );
  if (json) terminal.out(JSON.stringify(jobs));
  else if (jobs.length === 0) terminal.out("This machine has no automations.");
  else {
    const rows = jobs.map(({ app, job, nextRunAt, lastRun, source, off }) => [
      ...[app, job],
      lastRun
        ? `${lastRun.succeeded ? "Worked" : lastRun.stopped ? "Stopped" : "Failed"} ${timeWords(lastRun.endedAt)}`
        : "Never",
      nextRunAt
        ? timeWords(nextRunAt)
        : off
          ? "Off"
          : source
            ? "With a new version"
            : "Only by hand",
    ]);
    terminal.out(table([["APP", "JOB", "LAST RUN", "NEXT RUN"], ...rows]));
  }
  return 0;
}

export async function runAppJob(
  options: Options,
  name: string,
  job: string,
  { stops = false } = {},
): Promise<number> {
  const { apps } = await options.client.requireState();
  const app = findApp(apps, name);
  if (!app.about.jobs.some(({ service }) => service === job)) {
    throw new AgentProblem(
      `${app.id} has no job called ${job}. "snakeden jobs" lists them.`,
    );
  }
  return await carryOut(
    options,
    { kind: stops ? "stop-job" : "run-job", app: app.id, job },
    stops ? `${job} doesn't run anymore.` : `${job} is done.`,
  );
}

export async function showLogs(
  { client, terminal, json }: Options,
  name: string,
  query: Record<string, string>,
): Promise<number> {
  const app = findApp((await client.requireState()).apps, name);
  const isSingle =
    query.service !== undefined ||
    query.job !== undefined ||
    app.services.filter(({ role }) => role !== "job").length < 2;
  await client.logs({ app: app.id, ...query }, (line) => {
    if (json) return terminal.out(JSON.stringify(line));
    const { at, service, text } = line;
    const start = [at?.slice(0, 19).replace("T", " "), isSingle ? "" : service];
    terminal.out([...start.filter(Boolean), text].join("  "));
  });
  return 0;
}
