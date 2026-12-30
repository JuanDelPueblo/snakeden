import { describeChange } from "../core/change-words.ts";
import { toJson } from "./json.ts";
import type {
  Backup,
  ConfigSource,
  DenState,
  LogLine,
  Operation,
  RunState,
} from "../core/types.ts";
import type { AutomationLog } from "../features/automations/api.ts";
import type { KeyAnswer } from "../core/key-text.ts";
import {
  sizeWords,
  table as tableOf,
  timeWords,
} from "../agent/command/table.ts";
import { findProblems } from "../web/find-problems.ts";
import { CommandProblem, exits } from "./den-client.ts";
import {
  findApp,
  findMachine,
  findOne,
  onMachine,
  type Options,
  readState,
} from "./options.ts";
import {
  appShape,
  backupShape,
  backupsShape,
  changeShape,
  configShape,
  jobShape,
  machineShape,
  statusShape,
  vmShape,
  withoutBackup,
} from "./shapes.ts";

const stateWords: Record<RunState, string> = {
  running: "Running",
  starting: "Starting",
  stopped: "Stopped",
  partial: "Partly running",
  unhealthy: "Unhealthy",
  unknown: "Unknown",
};

/** A script gets everything, and a person what fits. */
const table = (rows: string[][]) =>
  tableOf(rows, {
    width: process.stdout.columns || Infinity,
    keepsFirst: true,
  });

/** Prints the answer, in the way that somebody wants it. */
function answer<T>(
  { terminal, json }: Options,
  value: T,
  words: () => string,
): number {
  terminal.out(json ? toJson(value) : words());
  return 0;
}

const listOr = (none: string, head: string[], rows: string[][]) =>
  rows.length === 0 ? none : table([head, ...rows]);

/** How the den is, and what is wrong. */
export async function showStatus(options: Options): Promise<number> {
  const { client } = options;
  const own = await client.get<KeyAnswer>("/api/keys/own");
  if (own.state !== "ready") throw notLoggedIn(client.address);
  const state = await readState(options);
  const problems = findProblems(state).filter(({ level }) => level !== "info");
  const { rights, name } = own;
  const den = { address: client.address, rights, name };
  return answer(options, statusShape(den, state, problems), () => {
    const { machines, apps } = state;
    const offline = machines.filter(({ online }) => online === false).length;
    const facts = [
      ["Den", client.address],
      [
        "This computer",
        `${name}, can ${rights === "look" ? "only look" : "also make changes"}`,
      ],
      [
        "Machines",
        `${machines.length}${offline > 0 ? `, ${offline} offline` : ""}`,
      ],
      ["Apps", String(apps.length)],
    ];
    const lines = facts.map(([label, value]) => `${label!.padEnd(15)}${value}`);
    const wrong = problems.map(({ title, text }) =>
      text ? `  ${title}\n    ${text}` : `  ${title}`,
    );
    return [
      ...lines,
      "",
      ...(wrong.length > 0
        ? ["Needs attention:", ...wrong]
        : ["Nothing needs attention."]),
    ].join("\n");
  });
}

export const notLoggedIn = (address: string) =>
  new CommandProblem(
    `This computer can't use ${address} anymore. Run "snakeden login ${address}".`,
    exits.notAllowed,
  );

export async function showMachines(options: Options): Promise<number> {
  const state = await readState(options);
  const all = state.machines.map((machine) => machineShape(machine, state));
  return answer(options, all, () =>
    listOr(
      "No machines yet.",
      ["MACHINE", "STATE", "SYSTEM", "APPS", ""],
      all.map((one) => [
        ...[one.id, one.state === "online" ? "Online" : offlineWords(one)],
        ...[one.system ?? "", String(one.apps)],
        one.restartNeeded
          ? "Needs a restart"
          : one.updateAvailable
            ? "Update ready"
            : "",
      ]),
    ),
  );
}

function offlineWords({
  state,
  offlineSince,
}: ReturnType<typeof machineShape>): string {
  if (state === "unknown") return "Unknown";
  return offlineSince ? `Offline ${timeWords(offlineSince)}` : "Offline";
}

export async function showApps(
  options: Options,
  machine?: string,
): Promise<number> {
  const state = await readState(options);
  const all = onMachine(state, state.apps, machine);
  const shapes = all.map((app) => appShape(app, state));
  return answer(options, shapes, () =>
    listOr(
      "No apps yet.",
      ["APP", "STATE", "VERSION", "MEMORY", "DATA", ""],
      all.map((app, n) => [
        app.id,
        app.isBusy ? "Changing" : stateWords[app.state],
        /:([^:/@]+)(@|$)/.exec(app.services[0]?.image ?? "")?.[1] ?? "",
        shapes[n]!.memoryBytes === undefined
          ? ""
          : sizeWords(shapes[n]!.memoryBytes),
        app.dataBytes === undefined ? "" : sizeWords(app.dataBytes),
        app.updateAvailable
          ? "Update ready"
          : app.updates?.length
            ? "Update on hold"
            : "",
      ]),
    ),
  );
}

export async function showVms(
  options: Options,
  machine?: string,
): Promise<number> {
  const state = await readState(options);
  const all = onMachine(state, state.vms, machine);
  return answer(options, all.map(vmShape), () =>
    listOr(
      "No VMs.",
      ["VM", "STATE", "THREADS", "MEMORY", ""],
      all.map((vm) => [
        ...[vm.id, stateWords[vm.state], String(vm.cpus)],
        `${Number((vm.memoryBytes / 1024 ** 3).toFixed(1))} GiB`,
        vm.problem ?? "",
      ]),
    ),
  );
}

/** Lists them, or shows what the last run of one has said. */
export async function showJobs(
  options: Options,
  name?: string,
): Promise<number> {
  if (name !== undefined) return await showJobLog(options, name);
  const { automations } = await readState(options);
  return answer(options, automations.map(jobShape), () =>
    listOr(
      "No automations.",
      ["AUTOMATION", "LAST RUN", "NEXT RUN"],
      automations.map(
        ({ id, running, lastRun, nextRunAt, waitsFor, isOff }) => [
          id,
          running
            ? "Running now"
            : lastRun
              ? `${lastRun.succeeded ? "Worked" : lastRun.stopped ? "Stopped" : "Failed"} ${timeWords(lastRun.at)}`
              : "Never",
          nextRunAt
            ? timeWords(nextRunAt)
            : isOff
              ? "Off"
              : waitsFor
                ? "With a new version"
                : "Only by hand",
        ],
      ),
    ),
  );
}

async function showJobLog(options: Options, name: string): Promise<number> {
  const { automations } = await readState(options);
  const { id } = findOne(automations, name, {
    ...{ what: "automation", list: "jobs" },
  });
  const { lines } = await options.client.get<AutomationLog>(
    "/api/automations/log",
    { id },
  );
  return answer(options, lines, () =>
    lines.length === 0
      ? "No output yet"
      : lines
          .map(({ at, text }) =>
            [at?.slice(0, 19).replace("T", " "), text]
              .filter(Boolean)
              .join("  "),
          )
          .join("\n"),
  );
}

export async function showEarlier(
  options: Options,
  name: string,
): Promise<number> {
  const app = findApp(await readState(options), name);
  const earlier = app.earlier ?? [];
  const all = earlier.map(({ id, at, before, images }) => ({
    ...{ id, at, before, images },
  }));
  return answer(options, all, () => {
    if (all.length === 0) {
      return `${app.name} has no earlier state to go back to.`;
    }
    const rows = all.map(({ id, at, images }) => [
      ...[id, timeWords(at)],
      images
        .map(({ image }) => image.split("@")[0]!.split("/").at(-1))
        .join(", "),
    ]);
    return `${table([["ID", "FROM", "VERSION"], ...rows])}\n\nTo go back: snakeden undo ${app.id} <id>`;
  });
}

/** The backups of an app in all places, newest first. The app itself can be gone. */
export async function readBackups(options: Options, name: string) {
  const state = await readState(options);
  // The folders of apps and machines are always small.
  const [machineName = "", appName] = name.toLowerCase().split("/");
  const app =
    appName === undefined ||
    state.apps.some(({ id }) => id === name.toLowerCase())
      ? findApp(state, name)
      : undefined;
  const machine = app?.machineId ?? findMachine(state.machines, machineName).id;
  const folder = app ? app.id.slice(app.machineId.length + 1) : appName!;
  const { backups, problems } = await options.client.get<{
    backups: Backup[];
    problems: { target: string; text: string }[];
  }>("/api/backups/list", { machine, item: `app:${folder}` });
  for (const { target, text } of problems) {
    options.terminal.error(`${target}: ${text}`);
  }
  return {
    ...{ app: folder, machine },
    backups: backups.toSorted((a, b) => b.at.localeCompare(a.at)),
  };
}

export async function showBackupsOf(
  options: Options,
  name: string,
): Promise<number> {
  const { app, machine, backups } = await readBackups(options, name);
  return answer(options, backups.map(backupShape), () => {
    if (backups.length === 0) return `${app} has no backups.`;
    const rows = backups.map(({ id, at, target, bytes, isIncomplete }) => [
      ...[id.slice(0, 8), timeWords(at), target],
      bytes === undefined ? "" : sizeWords(bytes),
      isIncomplete ? "Some files are missing" : "",
    ]);
    return `${table([["ID", "FROM", "TARGET", "SIZE", ""], ...rows])}\n\nTo restore one: snakeden restore ${machine}/${app} <id>`;
  });
}

export async function showBackups(
  options: Options,
  name?: string,
): Promise<number> {
  const state = await readState(options);
  const isMachine = (one: string) =>
    state.machines.some(
      (machine) =>
        machine.id === one || machine.name.toLowerCase() === one.toLowerCase(),
    );
  if (name !== undefined && !isMachine(name)) {
    return await showBackupsOf(options, name);
  }
  const all = onMachine(state, state.backups, name);
  return answer(options, all.map(backupsShape), () => {
    const targets = all.flatMap(({ targets }) => targets);
    const without = all.flatMap(({ machineId, items }) =>
      withoutBackup(items).map(
        (item) => item.appId ?? `${machineId}: ${item.name}`,
      ),
    );
    const problems = targets.flatMap(({ id, problems }) =>
      problems.map(({ text }) => `${id}: ${text}`),
    );
    return [
      listOr(
        "Nothing is backed up. Set it up in SnakeDen.",
        ["TARGET", "NOW", "LAST GOOD", "NEXT", "SIZE"],
        targets.map(({ id, kind, busy, last, goodAt, nextAt, bytes }) => [
          id,
          busy ? busy.step : last && !last.succeeded ? "Failed" : "",
          goodAt ? timeWords(goodAt) : "Never",
          nextAt ? timeWords(nextAt) : kind === "disk" ? "When plugged in" : "",
          bytes === undefined ? "" : sizeWords(bytes),
        ]),
      ),
      without.length > 0 && `Without a backup: ${without.join(", ")}`,
      problems.join("\n"),
    ]
      .filter(Boolean)
      .join("\n\n");
  });
}

/** The config of one machine. Its name can stay out while there is only one. */
export function findConfig(
  { machines, configSources }: DenState,
  name: string | undefined,
): ConfigSource {
  const [only, second] = configSources;
  if (!only) {
    throw new CommandProblem("No machine reads a config repo.");
  }
  if (name === undefined) {
    if (!second) return only;
    const names = configSources.map(({ id }) => id.replace(/^agent:/, ""));
    throw new CommandProblem(
      `Name one of these: ${names.join(", ")}.`,
      exits.wrongCommand,
    );
  }
  const own = configSources.find(({ id }) => id === name);
  if (own) return own;
  const machine = findMachine(machines, name);
  const found = configSources.find(({ id }) => id === `agent:${machine.id}`);
  if (found) return found;
  throw new CommandProblem(`${machine.name} doesn't read a config repo.`);
}

export function describeConfig(source: ConfigSource): string {
  const { name, checkedAt, changes, problem, open = [], trial } = source;
  const asked = checkedAt ? `, asked ${timeWords(checkedAt)}` : "";
  return [
    `${name}${asked}`,
    ...(problem ? [`  ${problem}`] : []),
    ...(trial
      ? [
          `  Undone ${timeWords(trial.until)}, unless you keep it: ${trial.titles.join(", ")}`,
        ]
      : []),
    ...(changes.length === 0 && !problem
      ? ["  Everything runs as Git has it."]
      : []),
    ...changes.flatMap(({ kind, title, details = [], ...more }) => [
      `  ${kind === "machine" ? "" : `${{ add: "Add", change: "Change", remove: "Remove" }[kind]} `}${title}`,
      ...details.map((line) => `    ${line}`),
      ...(more.warning ? [`    Careful: ${more.warning}`] : []),
      ...(more.problem ? [`    Problem: ${more.problem}`] : []),
      ...(more.isOnlyShown
        ? ["    SnakeDen only shows this. Change it there."]
        : []),
    ]),
    ...open.map((line) => `  To do by hand: ${line}`),
  ].join("\n");
}

export async function showConfig(
  options: Options,
  name?: string,
): Promise<number> {
  const state = await readState(options);
  const all =
    name === undefined ? state.configSources : [findConfig(state, name)];
  return answer(options, all.map(configShape), () =>
    all.length === 0
      ? "No machine reads a config repo."
      : all.map(describeConfig).join("\n\n"),
  );
}

/** Lets the machines ask Git now, and shows what they have found. */
export async function checkConfig(
  options: Options,
  name?: string,
): Promise<number> {
  const state = await readState(options);
  const all =
    name === undefined ? state.configSources : [findConfig(state, name)];
  let isFailed = false;
  await Promise.all(
    all.map(async ({ id, name }) => {
      try {
        await options.client.post("/api/config/check", { id });
      } catch (error) {
        const isOwn =
          error instanceof CommandProblem && error.exitCode === exits.failed;
        if (!isOwn) throw error;
        isFailed = true;
        options.terminal.error(`${name}: ${error.message}`);
      }
    }),
  );
  await showConfig(options, name);
  return isFailed ? exits.failed : 0;
}

export async function showActivity(
  options: Options,
  name: string | undefined,
  { failed, count }: { failed: boolean; count: number },
): Promise<number> {
  const app = name && findApp(await readState(options), name);
  const all: Operation[] = [];
  let before: string | undefined;
  while (all.length < count) {
    const page = await options.client.get<{
      operations: Operation[];
      more: boolean;
    }>("/api/operations", {
      ...(app && { kind: "app", target: app.id }),
      ...(failed && { failed: "1" }),
      ...(before && { before }),
    });
    all.push(...page.operations);
    before = page.operations.at(-1)?.id;
    if (!page.more || !before) break;
  }
  const shown = all.slice(0, count);
  return answer(options, shown.map(changeShape), () =>
    listOr(
      failed ? "No failed changes." : "No changes yet.",
      ["WHEN", "WHAT", "FROM", ""],
      shown.map((one) => [
        ...[timeWords(one.startedAt), describeChange(one)],
        one.automatic ? "By itself" : (one.from ?? ""),
        one.status === "running" ? "" : (one.problem ?? ""),
      ]),
    ),
  );
}

/**
 * The den doesn't say where the lines end that were there already. So they end with as many as were asked
 * for, after a moment without a new one, or at the latest a while after the first.
 */
const logMs = { quiet: 1200, longest: 4000, first: 6000 };

export async function showLogs(
  options: Options,
  name: string,
  service: string | undefined,
  { follow, count }: { follow: boolean; count: number },
): Promise<number> {
  const { client, terminal, json } = options;
  const app = findApp(await readState(options), name);
  if (service && !app.services.some((one) => one.name === service)) {
    const names = app.services.map(({ name }) => name).join(", ");
    throw new CommandProblem(
      `${app.name} has no part called ${service}. Its parts are ${names}.`,
    );
  }
  const isSingle = service !== undefined || app.services.length < 2;
  const print = (line: LogLine) => {
    if (json) return terminal.out(toJson(line));
    const { at, service, text } = line;
    const start = [at?.slice(0, 19).replace("T", " "), isSingle ? "" : service];
    terminal.out([...start.filter(Boolean), text].join("  "));
  };
  const query = new URLSearchParams({
    ...{ id: app.id, lines: String(count) },
    ...(service && { service }),
  });
  const leaving = new AbortController();
  let timer: Timer | undefined;
  let latest = Infinity;
  const leaveAfter = (ms: number) => {
    clearTimeout(timer);
    if (follow) return;
    const left = Math.min(ms, latest - performance.now());
    timer = setTimeout(() => leaving.abort(), left);
  };
  let waiting: LogLine[] = [];
  let isEarly = true;
  let isOpen = false;
  let arrived = 0;
  const flush = () => {
    isEarly = false;
    for (const line of waiting.slice(-count)) print(line);
    waiting = [];
  };
  const early = follow ? setTimeout(flush, logMs.quiet) : undefined;
  try {
    leaveAfter(logMs.first);
    for await (const { event, data } of client.events(
      `/api/apps/logs?${query}`,
      leaving.signal,
    )) {
      if (event === "problem") {
        const { problem } = JSON.parse(data) as { problem: string };
        throw new CommandProblem(problem);
      }
      if (event === "open") isOpen = true;
      if (event === "end") break;
      if (event !== "lines") continue;
      const lines = JSON.parse(data) as LogLine[];
      if (arrived === 0) latest = performance.now() + logMs.longest;
      arrived += lines.length;
      leaveAfter(logMs.quiet);
      if (isEarly) waiting.push(...lines);
      else lines.forEach(print);
      if (!follow && arrived >= count) break;
    }
  } finally {
    clearTimeout(timer);
    clearTimeout(early);
    flush();
  }
  if (!isOpen) throw client.silent();
  if (follow) {
    throw new CommandProblem("The logs have ended.", exits.noAnswer);
  }
  if (arrived === 0) {
    throw new CommandProblem(
      `No lines have come. ${app.name} may have written nothing, or its machine is slow.`,
    );
  }
  return 0;
}
