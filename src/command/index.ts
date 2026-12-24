import { parseArgs, type ParseArgsConfig } from "node:util";
import { toJson } from "./json.ts";
import {
  applyConfig,
  backUp,
  changeApp,
  changeVm,
  restoreApp,
  runJob,
  undoApp,
  updateApp,
} from "./change.ts";
import { CommandProblem, DenClient, exits } from "./den-client.ts";
import { logIn, logOut, readAddress } from "./login.ts";
import { type Login, Logins } from "./logins.ts";
import type { Options, Terminal } from "./options.ts";
import {
  checkConfig,
  showActivity,
  showApps,
  showBackups,
  showBackupsOf,
  showConfig,
  showEarlier,
  showJobs,
  showLogs,
  showMachines,
  showStatus,
  showVms,
} from "./show.ts";

type Flags = NonNullable<ParseArgsConfig["options"]>;
type Values = Record<string, string | boolean | undefined>;
type Command = {
  group: "Look" | "Change" | "This computer";
  /** What follows the name. One in brackets can be left out. */
  takes: string[];
  about: string;
  /** What else its help says, line by line. */
  more?: string[];
  flags?: Flags;
  run(options: Options, names: string[], flags: Values): Promise<number>;
};

const vmActions = ["start", "stop", "restart"] as const;
const asks = "Asks first. --yes agrees at once.";

const commands: Record<string, Command> = {
  status: {
    ...{ group: "Look", takes: [], run: showStatus },
    about: "Show what this computer may do, and what needs attention",
  },
  machines: {
    ...{ group: "Look", takes: [], run: showMachines },
    about: "List the machines",
  },
  apps: {
    ...{ group: "Look", takes: ["[machine]"] },
    about: "List the apps",
    run: (options, [machine]) => showApps(options, machine),
  },
  logs: {
    ...{ group: "Look", takes: ["app", "[part]"] },
    about: "Show the last 200 lines of an app, or of one part of it",
    more: [
      "-n <lines>  Show another number of lines, up to 5000",
      "-f          Wait for new lines, until Ctrl+C",
    ],
    flags: {
      follow: { type: "boolean", short: "f" },
      lines: { type: "string", short: "n" },
    },
    run: (options, [app = "", part], { follow, lines }) =>
      showLogs(options, app, part, {
        ...{ follow: follow === true, count: readCount(lines, 200, 5000) },
      }),
  },
  jobs: {
    ...{ group: "Look", takes: ["[automation]"] },
    about: "List the automations, or show the log of the last run of one",
    run: (options, [name]) => showJobs(options, name),
  },
  vms: {
    ...{ group: "Look", takes: ["[machine]"] },
    about: "List the VMs",
    run: (options, [machine]) => showVms(options, machine),
  },
  backups: {
    ...{ group: "Look", takes: ["[machine|app]"] },
    about: "Show how the backups are, or list those of an app",
    run: (options, [name]) => showBackups(options, name),
  },
  config: {
    ...{ group: "Look", takes: ["[machine]"] },
    about: "Show what Git has that the machines don't have yet",
    more: ['"snakeden check" asks Git first.'],
    run: (options, [machine]) => showConfig(options, machine),
  },
  activity: {
    ...{ group: "Look", takes: ["[app]"] },
    about: "List the last changes, and who has made them",
    more: [
      "-n <count>  Show another number than 20",
      "--failed    Show only those that failed",
    ],
    flags: {
      failed: { type: "boolean" },
      lines: { type: "string", short: "n" },
    },
    run: (options, [app], { failed, lines }) =>
      showActivity(options, app, {
        ...{ failed: failed === true, count: readCount(lines, 20, 1000) },
      }),
  },

  start: {
    ...{ group: "Change", takes: ["app"] },
    about: "Start an app",
    run: (options, [app = ""]) => changeApp(options, "start", app),
  },
  stop: {
    ...{ group: "Change", takes: ["app"] },
    about: "Stop an app until you start it again",
    run: (options, [app = ""]) => changeApp(options, "stop", app),
  },
  restart: {
    ...{ group: "Change", takes: ["app"] },
    about: "Restart an app",
    run: (options, [app = ""]) => changeApp(options, "restart", app),
  },
  update: {
    ...{ group: "Change", takes: ["app"] },
    about: "Install the new version of an app",
    more: ["If it doesn't work, the version before comes back with its data."],
    run: (options, [app = ""]) => updateApp(options, app),
  },
  undo: {
    ...{ group: "Change", takes: ["app", "[id]"] },
    about: "Take an app back to an earlier state, or list them",
    more: [
      "Everything that the app has saved since then is taken back too.",
      asks,
    ],
    run: (options, [app = "", id]) =>
      id ? undoApp(options, app, id) : showEarlier(options, app),
  },
  run: {
    ...{ group: "Change", takes: ["automation"] },
    about: "Run an automation now",
    more: ["--stop  End the run of now instead"],
    flags: { stop: { type: "boolean" } },
    run: (options, [name = ""], { stop }) =>
      runJob(options, name, { stops: stop === true }),
  },
  // An app and a VM can have the same name, so a VM never answers to "snakeden start".
  vm: {
    ...{ group: "Change", takes: ["start|stop|restart", "vm"] },
    about: "Start, shut down or restart a VM",
    run(options, [given = "", vm = ""]) {
      const action = vmActions.find((one) => one === given);
      if (!action) throw wrong(`${usageOf("vm")}`);
      return changeVm(options, action, vm);
    },
  },
  backup: {
    ...{ group: "Change", takes: ["machine|target"] },
    about: "Back up a machine now",
    more: [
      'With several places for backups, name one as "snakeden backups" does.',
    ],
    run: (options, [name = ""]) => backUp(options, name),
  },
  restore: {
    ...{ group: "Change", takes: ["app", "[id]"] },
    about: "Restore the data of an app, or list its backups",
    more: [
      "--then    Also bring back its version from that time",
      "--anyway  Do it even if files are missing in the backup",
      `The data that the app has now is replaced. ${asks}`,
    ],
    flags: { then: { type: "boolean" }, anyway: { type: "boolean" } },
    run: (options, [app = "", id], { then, anyway }) =>
      id
        ? restoreApp(options, app, id, {
            ...{ then: then === true, anyway: anyway === true },
          })
        : showBackupsOf(options, app),
  },
  check: {
    ...{ group: "Change", takes: ["[machine]"] },
    about: "Let the machines ask Git now, and show what it has",
    run: (options, [machine]) => checkConfig(options, machine),
  },
  apply: {
    ...{ group: "Change", takes: ["[machine]"] },
    about: "Make a machine and its apps what Git says",
    more: [`Shows every change first. ${asks}`],
    run: (options, [machine]) => applyConfig(options, machine),
  },
};

/** These don't need a key, or do something with it. */
const own: Record<string, Omit<Command, "run" | "group">> = {
  login: {
    takes: ["address"],
    about: "Let this computer use a den. You confirm it in a browser",
    more: ["--name <name>  How the den calls this computer"],
    flags: { name: { type: "string" } },
  },
  logout: { takes: [], about: "Remove the key of this computer" },
  dens: { takes: [], about: "List the dens that this computer may use" },
};

export const isOwnCommand = (name: string) => Object.hasOwn(own, name);

const all: Record<string, Omit<Command, "run">> = {
  ...commands,
  ...Object.fromEntries(
    Object.entries(own).map(([name, one]) => [
      name,
      { ...one, group: "This computer" as const },
    ]),
  ),
};

const wrong = (message: string) =>
  new CommandProblem(message, exits.wrongCommand);

function callOf(name: string): string {
  const takes = all[name]!.takes.map((one) =>
    one.startsWith("[") ? one : `<${one}>`,
  );
  return [name, ...takes].join(" ");
}
const usageOf = (name: string) => `Usage: snakeden ${callOf(name)}`;

const shared = `Every command knows these:
  --json         Answer in JSON, for programs. docs/command-line.md lists the fields
  --yes          Agree to the question that a command asks
  --den <address>
                 Use another den than the last one that you logged in to
  --help         Show what a command does`;

export function helpText(): string {
  const groups = ["Look", "Change", "This computer"] as const;
  const parts = groups.map((group) => {
    const lines = Object.keys(all)
      .filter((name) => all[name]!.group === group)
      .map((name) => `  ${callOf(name).padEnd(30)}${all[name]!.about}`);
    return [group, ...lines].join("\n");
  });
  return [
    "Usage: snakeden <command>",
    "Uses your den from another computer, like the app and with the same history.",
    ...parts,
    `An app is called like "home-server/jellyfin". When only one machine has it, "jellyfin" is enough.`,
    shared,
    "Exit codes: 0 it worked, 1 it failed, 2 wrong command, 3 the den doesn't answer, 4 not allowed.",
  ].join("\n\n");
}

export function commandHelp(name: string): string | undefined {
  if (!Object.hasOwn(all, name)) return undefined;
  const { about, more = [] } = all[name]!;
  const lines = [`${about}.`, ...more].join("\n");
  return [usageOf(name), lines, shared].join("\n\n");
}

function readCount(
  given: string | boolean | undefined,
  usual: number,
  most: number,
): number {
  if (given === undefined) return usual;
  const count = Number(given);
  if (Number.isInteger(count) && count >= 1 && count <= most) return count;
  throw wrong(`-n takes a number from 1 to ${most}.`);
}

/** Answers with the exit code. Everything that goes wrong is said on `terminal`. */
export async function runCommand(
  args: string[],
  terminal: Terminal,
  logins = new Logins(),
): Promise<number> {
  const isJson = args.includes("--json");
  try {
    return await run(args, terminal, logins);
  } catch (error) {
    if (!(error instanceof CommandProblem)) throw error;
    if (isJson) terminal.out(toJson({ problem: error.message }));
    else terminal.error(error.message);
    return error.exitCode;
  }
}

async function run(
  args: string[],
  terminal: Terminal,
  logins: Logins,
): Promise<number> {
  const [first = "", ...others] = args.filter((one) => one !== "-h");
  const wantsHelp =
    args.includes("--help") || args.includes("-h") || first === "help";
  if (args.length === 0 || wantsHelp) {
    const named = [first, ...others].find((name) => Object.hasOwn(all, name));
    terminal.out((named && commandHelp(named)) ?? helpText());
    return args.length === 0 ? exits.wrongCommand : 0;
  }
  // "--den" can also come first.
  const at = args.findIndex(
    (one, i) => !one.startsWith("-") && args[i - 1] !== "--den",
  );
  const name = args[at] ?? "";
  if (!Object.hasOwn(all, name)) {
    throw wrong(
      `No command is called ${name || first}. "snakeden --help" lists them.`,
    );
  }
  const { takes, flags = {} } = all[name]!;
  const { names, given } = readArgs(name, args.toSpliced(at, 1), takes, flags);
  const json = given.json === true;
  if (name === "login") {
    const { name: called } = given;
    const as = typeof called === "string" ? called : undefined;
    return await logIn({ logins, terminal, json }, names[0]!, as);
  }
  if (name === "dens") return showDens(logins, terminal, json);
  const login = chooseDen(logins.list(), given.den);
  if (name === "logout") {
    return await logOut({ logins, terminal, json }, login);
  }
  const options: Options = {
    client: await reach(login, terminal),
    ...{ terminal, json, yes: given.yes === true },
    noteHome(url) {
      try {
        logins.setHome(login.address, url);
      } catch {
        // Nothing depends on it now.
      }
    },
  };
  return await commands[name]!.run(options, names, given);
}

/** The main den, or its home den when only that answers. */
async function reach(
  { address, key, home }: Login,
  terminal: Terminal,
): Promise<DenClient> {
  const main = new DenClient(address, key);
  if (!home || (await main.answers())) return main;
  const other = new DenClient(home, key);
  if (!(await other.answers())) return main;
  terminal.error(
    `${address} doesn't answer. The home den ${home} answers in its place.`,
  );
  return other;
}

function chooseDen(all: Login[], given: string | boolean | undefined): Login {
  if (typeof given === "string") {
    const address = readAddress(given);
    const found = all.find((one) => one.address === address);
    if (found) return found;
    throw new CommandProblem(
      `This computer isn't logged in to ${address}. Run "snakeden login ${address}".`,
      exits.notAllowed,
    );
  }
  const [last] = all;
  if (last) return last;
  throw new CommandProblem(
    'This computer isn\'t logged in. Run "snakeden login" with the address of your den.',
    exits.notAllowed,
  );
}

function showDens(logins: Logins, terminal: Terminal, json: boolean): number {
  const all = logins.list().map(({ address }) => address);
  if (json) terminal.out(toJson(all));
  else terminal.out(all.join("\n") || "This computer isn't logged in.");
  return 0;
}

function readArgs(
  name: string,
  args: string[],
  takes: string[],
  flags: Flags,
): { names: string[]; given: Values } {
  let parsed: { values: Values; positionals: string[] };
  try {
    parsed = parseArgs({
      args,
      options: {
        ...flags,
        json: { type: "boolean" },
        yes: { type: "boolean" },
        den: { type: "string" },
      },
      allowPositionals: true,
    }) as typeof parsed;
  } catch (error) {
    const [problem = ""] = (error as Error).message.split(". ");
    throw wrong(`${problem.replace(/\.$/, "")}.\n${usageOf(name)}`);
  }
  const { positionals: names, values: given } = parsed;
  const least = takes.filter((one) => !one.startsWith("[")).length;
  if (names.length < least || names.length > takes.length) {
    throw wrong(usageOf(name));
  }
  return { names, given };
}
