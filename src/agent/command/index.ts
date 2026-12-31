import { parseArgs, type ParseArgsConfig } from "node:util";
import { Usage } from "../join.ts";
import { backUpNow, restoreAll, restoreApp, showBackups } from "./backups.ts";
import { showChanges } from "./changes.ts";
import {
  applyMachine,
  changeVm,
  keepMachine,
  showMachine,
  showVms,
} from "./machine.ts";
import {
  changeApp,
  checkGit,
  type Options,
  runAppJob,
  showApps,
  showJobs,
  showLogs,
  undoApp,
  updateApp,
} from "./apps.ts";

type Flags = NonNullable<ParseArgsConfig["options"]>;
type Values = Record<string, string | boolean | undefined>;
type Command = {
  /** What follows the name. One in brackets can be left out. */
  takes: string[];
  flags?: Flags;
  run(options: Options, names: string[], flags: Values): Promise<number>;
};

const vmActions = ["start", "stop", "restart"] as const;

/** The commands that the service answers. */
const commands: Record<string, Command> = {
  apps: { takes: [], run: showApps },
  start: {
    takes: ["app"],
    run: (options, [app = ""]) => changeApp(options, "start", app),
  },
  stop: {
    takes: ["app"],
    run: (options, [app = ""]) => changeApp(options, "stop", app),
  },
  restart: {
    takes: ["app"],
    run: (options, [app = ""]) => changeApp(options, "restart", app),
  },
  update: {
    takes: ["app"],
    run: (options, [app = ""]) => updateApp(options, app),
  },
  undo: {
    takes: ["app", "[id]"],
    run: (options, [app = "", id]) => undoApp(options, app, id),
  },
  backups: {
    takes: ["[app]"],
    run: (options, [app]) => showBackups(options, app),
  },
  backup: {
    takes: ["[target]"],
    run: (options, [target]) => backUpNow(options, target),
  },
  restore: {
    takes: ["[app]", "[id]"],
    flags: {
      all: { type: "string" },
      then: { type: "boolean" },
      anyway: { type: "boolean" },
    },
    run(options, [app, id], { all, then, anyway }) {
      if (typeof all === "string" && !app) return restoreAll(options, all);
      if (!app || all !== undefined) {
        throw new Usage(
          "Usage: snakeden restore <app> [id], or snakeden restore --all <target>",
        );
      }
      const given = { isOld: then === true, isSure: anyway === true };
      return restoreApp(options, app, id, given);
    },
  },
  jobs: { takes: [], run: showJobs },
  run: {
    takes: ["app", "job"],
    flags: { stop: { type: "boolean" } },
    run: (options, [app = "", job = ""], { stop }) =>
      runAppJob(options, app, job, { stops: stop === true }),
  },
  check: { takes: [], run: checkGit },
  changes: { takes: [], run: showChanges },
  machine: { takes: [], run: showMachine },
  apply: { takes: [], run: applyMachine },
  keep: { takes: [], run: keepMachine },
  vms: { takes: [], run: showVms },
  // An app and a VM can have the same name, so a VM never answers to "snakeden start".
  vm: {
    takes: ["start|stop|restart", "vm"],
    run(options, [given = "", vm = ""]) {
      const action = vmActions.find((one) => one === given);
      if (!action) {
        throw new Usage("Usage: snakeden vm <start|stop|restart> <vm>");
      }
      return changeVm(options, action, vm);
    },
  },
  logs: {
    takes: ["app", "[service]"],
    flags: {
      follow: { type: "boolean", short: "f" },
      lines: { type: "string", short: "n" },
      failed: { type: "boolean" },
      job: { type: "string" },
    },
    run(options, [app = "", service], { follow, lines = "200", failed, job }) {
      const count = Number(lines);
      if (!Number.isInteger(count) || count < 1 || count > 5000) {
        throw new Usage("-n takes a number from 1 to 5000.");
      }
      if ([follow, failed, job].filter(Boolean).length > 1) {
        throw new Usage("Use only one of -f, --failed and --job.");
      }
      return showLogs(options, app, {
        lines: String(count),
        ...(service && { service }),
        ...(follow && { follow: "1" }),
        ...(failed && { failed: "1" }),
        ...(typeof job === "string" && { job }),
      });
    },
  },
};

/** Whether the service answers it. */
export const isServiceCommand = (name: string) => Object.hasOwn(commands, name);

/** Answers with the exit code, and throws `Usage` for a wrong command. */
export async function runServiceCommand(
  name: string,
  values: string[],
  options: Omit<Options, "json">,
): Promise<number> {
  const { takes, flags = {}, run } = commands[name]!;
  const { names, given } = readCommand(name, values, takes, flags);
  return await run({ ...options, json: given.json === true }, names, given);
}

/** Takes what follows a command apart. Every command knows `--json`. */
export function readCommand(
  name: string,
  values: string[],
  takes: string[],
  flags: Flags = {},
): { names: string[]; given: Values } {
  const usage = `Usage: snakeden ${[name, ...takes.map((one) => (one.startsWith("[") ? one : `<${one}>`))].join(" ")}`;
  let parsed: { values: Values; positionals: string[] };
  try {
    parsed = parseArgs({
      args: values,
      options: { ...flags, json: { type: "boolean" } },
      allowPositionals: true,
    }) as typeof parsed;
  } catch (error) {
    const [problem = ""] = (error as Error).message.split(". ");
    throw new Usage(`${problem.replace(/\.$/, "")}.\n${usage}`);
  }
  const { positionals: names, values: given } = parsed;
  const least = takes.filter((one) => !one.startsWith("[")).length;
  if (names.length < least || names.length > takes.length) {
    throw new Usage(usage);
  }
  return { names, given };
}
