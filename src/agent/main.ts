import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isOwnCommand, runCommand } from "../command/index.ts";
import { Logins } from "../command/logins.ts";
import {
  endWithReader,
  endProgram,
  realTerminal,
} from "../command/terminal.ts";
import { Access } from "./access.ts";
import {
  type AgeKey,
  ageKeyOf,
  keyFileIn,
  newAgeKey,
  readAgeKey,
  saveAgeKey,
} from "./age-key.ts";
import { runAgent } from "./agent-process.ts";
import { createAppEngine } from "./apps/engine.ts";
import { layoutOf } from "./apps/layout.ts";
import { markOf } from "./apps/leftovers.ts";
import { connectDocker } from "./docker/docker.ts";
import { createFirewall } from "./apps/firewall.ts";
import { createForeignFirewall } from "./apps/foreign-firewall.ts";
import { isMountPointOfHost } from "./apps/machine.ts";
import { Queue } from "./apps/queue.ts";
import { createBackups } from "./backups/backups.ts";
import { backupLayoutOf } from "./backups/layout.ts";
import { bootcUpdater } from "./bootc.ts";
import {
  containerJobs,
  containerService,
  problemOfMount,
  requireFolder,
  supervise,
} from "./container.ts";
import { ChangedFiles } from "./changed-files.ts";
import { countStates } from "./command/apps.ts";
import { checkDisks } from "./command/check-disks.ts";
import { table } from "./command/table.ts";
import { describeUps } from "./command/machine.ts";
import { Client } from "./command/client.ts";
import { runCompose } from "./command/compose.ts";
import {
  isServiceCommand,
  readCommand,
  runServiceCommand,
} from "./command/index.ts";
import { denAddress } from "./address.ts";
import { debianUpdater } from "./debian-updates.ts";
import { foreignUpdater } from "./foreign-updater.ts";
import { etcOf, hostKind, releaseOf } from "./host.ts";
import { debianChanger } from "./machine/debian-change.ts";
import { foreignSettings } from "./machine/foreign.ts";
import {
  keptSystems,
  separateData,
  startOlder,
} from "./machine/debian-keeper.ts";
import { debianPaths, systemPaths } from "./machine/files.ts";
import { createMachineSettings } from "./machine/settings.ts";
import { join as joinDen, Usage } from "./join.ts";
import {
  type Architecture,
  architectures,
  agentVersion,
  isRepoAddress,
} from "./protocol.ts";
import { releaseKey } from "./release-key.ts";
import {
  programPath,
  updateProgram,
  versionLine,
  wentBack,
} from "./release.ts";
import { createReporter } from "./report.ts";
import { type Machine, runJob } from "./requests.ts";
import { run } from "./run.ts";
import {
  cannotRun,
  jobRunner,
  leave,
  readStatus,
  restartMachine,
  runtimeFolder,
  runTrial,
  type Status,
  systemdService,
  trial,
  waitForConnection,
  writeStatus,
} from "./service.ts";
import { setUp } from "./setup/index.ts";
import { askInTerminal } from "./setup/terminal.ts";
import { askOnTerminal } from "./terminal.ts";
import { addressesOf, dataFolder, JobStore, Store } from "./store.ts";
import { AgentProblem } from "./system.ts";

// Exit codes: 1 when it failed, 2 for a wrong command. `compose` ends with that of Docker Compose.
const usage = `Usage: snakeden <command>

Apps
  apps                       List the apps of this machine
  start <app>                Start an app
  stop <app>                 Stop an app until you start it again
  restart <app>              Restart an app
  update <app>               Install what Git has for an app
  check                      Show what Git has that isn't installed
  undo <app> [id]            Go back to an earlier state, or list them
  logs <app> [service]       Show logs. -f follows them, -n sets how many lines
                             --failed: of the last update that failed
                             --job <job>: of the last run of a job
  jobs                       List the automations
  run <app> <job>            Run an automation now. --stop: end the run of now
  compose <app> <command>    Use Docker Compose with the files of an app

Backups
  backups [app]              Show how the backups are, or list those of an app
  backup [target]            Back up now
  restore <app> [id]         Restore the data of an app, or list its backups
                             --then: also run its version from then
                             --anyway: even if files are missing in it
  restore --all <target>     After a new installation: bring all apps back

Machine
  status                     Show how this machine is
  check-disks                Check whether the disks on USB are good for backups.
                             Nothing is written to them
  changes                    Show which files of the system somebody has changed
  setup                      Make this the first machine, or bring it back after
                             it was installed again. --again: the second one
  machine                    Show what differs from its machine.toml, and its
                             shares, snapshots and UPS
  apply                      Make this machine what its machine.toml says
  keep                       Keep a change of SSH, the firewall or the network on
                             Debian, which is undone otherwise
  systems [id]               List the systems from before updates of Debian, or go
                             back to one
  vms                        List the VMs
  vm <start|stop|restart> <vm>
                             Start, shut down or restart a VM
  join <address> <key>       Join a den, with the key from "Add machine"
                             --key: give this machine its old key for secrets
  address <address>          Use another address of the same den
  dens                       List the dens that this machine trusts
  repo [address]             Show the config repo, or use another one
  key                        Show the public key for secrets
  leave                      Leave the den
  version                    Show the version of this program

--json gives an answer for programs. "snakeden login <address>" lets this computer
use a whole den, and "--den <address>" sends a command there.`;

const store = new Store();
const jobs = new JobStore();
const access = new Access(dataFolder);
const client = new Client(runtimeFolder);
const terminal = {
  out: (text: string) => void process.stdout.write(`${text}\n`),
  error: (text: string) => void process.stderr.write(`${text}\n`),
};
const architecture = architectures.find((one) => one === process.arch) as
  Architecture | undefined;

const kind = hostKind();
/** Set when the system of this machine isn't SnakeDen's, and looks after itself. */
const host = kind === "image" ? undefined : kind;
const isContainer = kind === "container";
const etc = etcOf(kind);
/** What changes a machine with its own Debian, once somebody has agreed to it. */
const debian = host === "debian" ? debianChanger({ run }) : undefined;
const updater =
  host === "debian"
    ? debianUpdater({ run, changer: debian })
    : host
      ? foreignUpdater()
      : bootcUpdater();
const service = isContainer ? containerService() : systemdService(kind);
const runner = isContainer ? containerJobs([process.execPath]) : jobRunner;
/** Where to look when the agent doesn't connect. */
const logCommand = isContainer
  ? "the log of the app in TrueNAS"
  : '"journalctl -u snakeden-agent"';

function onlyInService(): never {
  throw new Error("Only the service does this.");
}
/** What both the service and the process of a job can do. */
const machine: Machine = {
  bootId: readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(),
  updater,
  report: onlyInService,
  testDisk: onlyInService,
  tellSealed: onlyInService,
  tellListed: onlyInService,
  tellEntries: onlyInService,
  tellVmCopies: onlyInService,
  tellSealedBackup: onlyInService,
  tellJobLog: onlyInService,
  tellFileChange: onlyInService,
  tellPlaces: onlyInService,
  showFile: onlyInService,
  downloads: { run: onlyInService, hold: onlyInService },
  backups: {
    ...{ work: onlyInService, stop: onlyInService, list: onlyInService },
    ...{ browse: onlyInService, seal: onlyInService, hold: onlyInService },
    listVmCopies: onlyInService,
    restoreVmCopy: onlyInService,
  },
  apps: {
    ...{ check: onlyInService, change: onlyInService, hold: onlyInService },
    isWaiting: onlyInService,
    findNewer: onlyInService,
    ...{ seal: onlyInService, endingOf: onlyInService },
    ...{ makeSpace: onlyInService, canMakeSpace: onlyInService },
    ...{ stopJob: onlyInService, readJobLog: onlyInService },
  },
  dns: { pause: onlyInService },
  own: {
    ...{ change: onlyInService, changesNetwork: onlyInService },
    ...{ endingOf: onlyInService, findPlaces: onlyInService },
    ...{ forgetLook: onlyInService, keep: onlyInService },
  },
  async restart() {
    if (isContainer) {
      throw new AgentProblem(
        "SnakeDen can't restart this machine. Restart it in its own system.",
      );
    }
    await (debian ? debian.restart() : restartMachine());
  },
  async replaceProgram(program, step) {
    if (isContainer) {
      throw new AgentProblem(
        "SnakeDen's program is a container on this machine. Change the version of its image there.",
      );
    }
    const options = {
      path: programPath,
      addresses: addressesOf(requireJoined()),
      releaseKey,
      version: agentVersion,
      architecture: architecture!,
      trial,
    };
    await updateProgram(program, options, step);
  },
  async leave() {
    if (!(await leave(store, access, service))) {
      throw new Error("Something is still here.");
    }
  },
};

function requireJoined() {
  const state = store.read();
  if (!state) throw new AgentProblem("This machine hasn't joined a den.");
  return state;
}

let status: Status = { version: agentVersion, connected: false };
function noteStatus(change: Partial<Status>): void {
  status = { ...status, ...change };
  try {
    writeStatus(status);
  } catch (error) {
    console.error("Couldn't write down the state of the line:", error);
  }
}

/** The dens that may look after this machine. */
async function showDens(json: boolean): Promise<number> {
  const state = requireJoined();
  const now = (await service.isRunning()) ? readStatus() : undefined;
  const dens = [
    {
      ...{ den: "main", address: addressesOf(state)[0]! },
      connected: now?.connected === true,
    },
    ...(state.home
      ? [
          {
            ...{ den: "home", address: state.home.url },
            connected: now?.homeConnected === true,
          },
        ]
      : []),
  ];
  if (json) terminal.out(JSON.stringify(dens));
  else {
    const rows = dens.map(({ den, address, connected }) => [
      ...[den === "main" ? "Main den" : "Home den", address],
      connected ? "Connected" : "Not connected",
    ]);
    terminal.out(table(rows));
  }
  return 0;
}

/** Without the service, because somebody who needs an older system may not have a working one. */
async function showSystems(id: string | undefined, json: boolean) {
  const paths = { helpers: debianPaths.helpers };
  if (id !== undefined) {
    await startOlder(id, run, paths);
    if (json) terminal.out(JSON.stringify({ id }));
    else terminal.out("The older system starts with the next restart.");
    return 0;
  }
  const systems = await keptSystems(run, paths);
  if (json) terminal.out(JSON.stringify(systems));
  else if (systems.length === 0) {
    terminal.out(
      "No older systems are kept here. Set snapshots in [updates] of machine.toml for that.",
    );
  } else {
    const rows = systems.map(({ id, at, kernel, why }) => [
      ...[id, new Date(at).toLocaleString(), kernel, why],
    ]);
    terminal.out(table(rows));
  }
  return 0;
}

async function runService(): Promise<number> {
  const stopping = new AbortController();
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(signal, () => stopping.abort());
  }
  // One forgotten error shouldn't end the connection.
  process.on("unhandledRejection", (error) =>
    console.error("An error was not handled:", error),
  );
  const firewallChanges = new Queue();
  const forApps = host
    ? createForeignFirewall(run, dataFolder)
    : createFirewall(run, undefined, firewallChanges);
  const firewall = debian?.aroundApps(forApps) ?? forApps;
  await debian
    ?.recover()
    .catch((error) => console.error("Couldn't undo a change:", error));
  await firewall
    .load?.()
    .catch((error) => console.error("Couldn't load the firewall:", error));
  try {
    await runAgent(
      {
        ...{ store, jobs, access, machine, run, runner },
        ...(host && { host }),
        ...{ architecture: architecture!, folder: dataFolder, runtimeFolder },
        incusSocket: (debian ? debianPaths : systemPaths).incus,
        docker: connectDocker({
          ...{ run, socket: "/var/run/docker.sock", home: "/root" },
          emptyFolder: layoutOf(dataFolder).empty,
          builderFolder: `${layoutOf(dataFolder).builds}/builder`,
          mark: markOf(dataFolder),
        }),
        reporter: createReporter(updater, {
          ...(host && { readRelease: async () => releaseOf(etc) }),
          ...(isContainer && { onlyFolder: dataFolder }),
        }),
        makeChangedFiles: (options) =>
          host ? noChangedFiles : new ChangedFiles(options),
        ageKey: () => readAgeKey(dataFolder),
        makeEngine: (machine) => (repo) =>
          createAppEngine({
            ...{ machine, repo, root: dataFolder },
            keyFile: keyFileIn(dataFolder),
            ...{ etc, firewall },
            ...(isContainer && { isMounted: isMountPointOfHost }),
          }),
        makeBackups: (machine, files, engine) =>
          createBackups({
            ...{ machine, files, engine, root: dataFolder },
            keyFile: keyFileIn(dataFolder),
            ...(isContainer && { hasForeignVms: true }),
          }),
        makeSettings: (readConfig, reachDen) =>
          isContainer
            ? foreignSettings(readConfig)
            : createMachineSettings({
                readConfig,
                reachDen,
                firewallChanges,
                ...(debian && { debian: { changer: debian } }),
              }),
        changed(address) {
          noteStatus({ connected: address !== undefined, address });
        },
        homeChanged: (address) =>
          noteStatus({ homeConnected: address !== undefined }),
      },
      stopping.signal,
    );
    return 0;
  } catch (error) {
    if (!(error instanceof AgentProblem)) throw error;
    console.error(error.message);
    return cannotRun;
  }
}

/** What a person changes in the files of another system is no business of SnakeDen. */
const noChangedFiles = {
  listSome: async () => undefined,
  list: async () => [],
  show: async (): Promise<never> => {
    throw new AgentProblem("SnakeDen doesn't look after this file.");
  },
};

/** The first process of the container. */
async function runContainer(): Promise<number> {
  if (!isContainer)
    throw new Usage("Only the container of SnakeDen does this.");
  requireFolder(dataFolder);
  const stopping = new AbortController();
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(signal, () => stopping.abort());
  }
  await supervise(
    {
      command: [process.execPath, "agent"],
      hasJoined: () => existsSync(join(dataFolder, "state.json")),
      findProblem: () => problemOfMount(run, dataFolder),
      cannotRun,
    },
    stopping.signal,
  );
  return 0;
}

async function finishUpdate(version: number): Promise<number> {
  const connected = await runTrial(version);
  // The process of the job says the same, but a restart of the machine ends it.
  const job = jobs.list().findLast(({ kind }) => kind === "update-agent");
  if (job) {
    jobs.change(
      job.id,
      connected
        ? { status: "succeeded", step: undefined, problem: undefined }
        : { status: "failed", problem: wentBack },
    );
  }
  return 0;
}

async function joinHere(
  address: string,
  secret: string,
  asksForKey: boolean,
): Promise<number> {
  requireHost();
  const given = asksForKey ? await askForKey() : undefined;
  const code = await joinDen(address, secret, {
    // The service needs it from its first moment on.
    beforeStart() {
      if (given) saveAgeKey(dataFolder, given);
      else if (!readAgeKey(dataFolder)) {
        const key = newAgeKey();
        saveAgeKey(dataFolder, key);
        showKey(key);
      }
    },
    store,
    logCommand,
    service: {
      ...service,
      isConnected: async () => (await waitForConnection(30_000)) !== undefined,
    },
  });
  return code;
}

async function setUpHere(given: {
  again?: unknown;
  answers?: unknown;
  yes?: unknown;
}): Promise<number> {
  requireHost();
  if (isContainer) {
    throw new AgentProblem(
      "Setup makes the first machine, and that can't be this one. Set up another one first, and add this one there.",
    );
  }
  let file: string | undefined;
  if (typeof given.answers === "string") {
    try {
      file = readFileSync(given.answers, "utf8");
    } catch {
      throw new AgentProblem(`The file ${given.answers} can't be read.`);
    }
  }
  const control = {
    ...service,
    isConnected: async () =>
      (await service.isRunning()) &&
      (await waitForConnection(3_000)) !== undefined,
  };
  return await setUp({
    ...{ run, root: dataFolder, store, access, client },
    temporary: `${runtimeFolder}-setup`,
    service: control,
    ...(host && { isForeign: true }),
    async join(address, key) {
      await joinDen(address, key, { store, logCommand, service: control });
    },
    say: terminal.out,
    ...(process.stdin.isTTY && process.stdout.isTTY && { ask: askInTerminal }),
    ...{ environment: process.env, file },
    ...{ yes: given.yes === true, again: given.again === true },
  });
}

function requireHost(): void {
  if (kind) return;
  throw new AgentProblem(
    "SnakeDen can't run on this system. Use Debian 13, TrueNAS with the custom app, or SnakeDen's own system.",
  );
}

/** The key that this machine had before it was installed anew. */
async function askForKey(): Promise<AgeKey> {
  for (;;) {
    const text = await askOnTerminal(
      "The key for secrets that you saved, which starts with AGE-SECRET-KEY-1 (what you type stays invisible):",
    );
    const key = ageKeyOf(text);
    if (key) return key;
    console.log("That isn't a whole key.");
  }
}

function showKey({ publicKey, privateKey }: AgeKey): void {
  console.log(`
This key opens the secrets of this machine in the config repo:

  ${privateKey}

Save it in your password manager now, because it isn't shown again. You need it
when you install this machine anew.

Its public key encrypts the secrets. Put it into .sops.yaml for this machine:

  ${publicKey}
`);
}

function showPublicKey(json: boolean): number {
  const publicKey = readAgeKey(dataFolder)?.publicKey;
  if (!publicKey) {
    throw new AgentProblem("This machine has no key for secrets yet.");
  }
  terminal.out(json ? JSON.stringify({ publicKey }) : publicKey);
  return 0;
}

async function chooseRepo(address: string | undefined, json: boolean) {
  requireJoined();
  if (address === undefined) {
    const url = access.repo()?.url;
    if (!url && !json)
      throw new AgentProblem("This machine doesn't know the config repo yet.");
    terminal.out(json ? JSON.stringify({ url }) : url!);
    return 0;
  }
  if (!isRepoAddress(address)) {
    throw new Usage(
      "Write the address like https://github.com/owner/name.git, without a password in it.",
    );
  }
  access.chooseRepo(address);
  await service.restart();
  terminal.out(
    "Saved. SnakeDen uses it as soon as the settings of the den name the same one.",
  );
  return 0;
}

async function changeAddress(address: string): Promise<number> {
  const given = denAddress(address);
  if (!given) {
    throw new Usage(
      "The address must start with https:// and have nothing after the name.",
    );
  }
  const state = requireJoined();
  const before = state.addresses.find((one) => one !== given);
  store.save({
    ...state,
    given,
    addresses: before ? [given, before] : [given],
  });
  await service.restart();
  const connected = await waitForConnection(40_000);
  if (connected) {
    console.log(`Connected to ${connected}`);
    return 0;
  }
  console.error(`Saved, but the den hasn't answered yet. See ${logCommand}.`);
  return 1;
}

async function showStatus(json: boolean): Promise<number> {
  const state = store.read();
  if (!state) {
    if (json) terminal.out(JSON.stringify({ joined: false }));
    else terminal.out("This machine hasn't joined a den.");
    return 1;
  }
  const status = (await service.isRunning()) ? readStatus() : undefined;
  const connected = status?.connected ?? false;
  // The service can be too old, or in trouble. The rest is still true then.
  const local = await client.state().catch(() => undefined);
  const running = jobs.list().filter((job) => job.status === "running");
  const version = status?.version ?? agentVersion;
  if (json) {
    terminal.out(
      JSON.stringify({
        ...{ joined: true, machine: state.machineId, version, connected },
        ...{ den: addressesOf(state), running, apps: local?.apps },
        own: local?.machine,
      }),
    );
    return connected ? 0 : 1;
  }
  const changes = local?.machine.look?.changes.length ?? 0;
  const ups = local?.machine.ups;
  const facts = [
    ["Machine", state.machineId],
    ["Den", addressesOf(state).join(", ")],
    [
      "Connection",
      connected
        ? `Connected to ${status!.address}`
        : `Not connected. See ${logCommand}`,
    ],
    ["Version", `${version}`],
    ...(local ? [["Apps", countStates(local.apps)]] : []),
    ...(changes > 0
      ? [
          [
            "Changes",
            `${changes} in Git for this machine, see "snakeden machine"`,
          ],
        ]
      : []),
    ...(ups ? [["UPS", describeUps(ups)]] : []),
    ...(local?.apps.problem ? [["Problem", local.apps.problem]] : []),
    ...running.map(({ kind, app, step }) => [
      "Running",
      [kind, app, step].filter(Boolean).join(", "),
    ]),
  ];
  for (const [name, value] of facts) {
    terminal.out(`${name!.padEnd(12)}${value}`);
  }
  return connected ? 0 : 1;
}

const flagsOf: Record<
  string,
  Record<string, { type: "boolean" | "string" }>
> = {
  join: { key: { type: "boolean" } },
  setup: {
    again: { type: "boolean" },
    answers: { type: "string" },
    yes: { type: "boolean" },
  },
};

/** What only makes sense on the machine itself. */
const localCommands = [
  ...["agent", "job", "trial", "join", "address", "repo", "key", "leave"],
  ...["container", "setup", "version", "compose", "machine", "check-disks"],
  ...["keep", "systems", "separate-data"],
];

/** Whether a command is for a den, and not for the service on this machine. */
function isForDen(args: string[]): boolean {
  const [command = ""] = args;
  if (localCommands.includes(command)) return false;
  const isRoot = process.getuid?.() === 0;
  // On a machine, these are the dens that it trusts itself.
  if (command === "dens" && isRoot && new Store().read()) return false;
  if (isOwnCommand(command) || args.includes("--den")) return true;
  // A computer that isn't a machine of SnakeDen has no service to ask.
  if (!existsSync(dataFolder) && kind !== "image") return true;
  return !isRoot && new Logins().list().length > 0;
}

/** The lines about one command, or all of them. */
function helpFor(command: string): string {
  const lines = usage.split("\n");
  const start = lines.findIndex((line) => line.startsWith(`  ${command} `));
  if (!command || start < 0) return usage;
  const next = lines.findIndex(
    (line, i) => i > start && !line.startsWith(" ".repeat(10)),
  );
  return lines.slice(start, next).join("\n");
}

async function main(args: string[]): Promise<number> {
  if (isForDen(args)) return await runCommand(args, realTerminal);
  const [command = "", ...values] = args;
  const wantsHelp = values.includes("--help") && command !== "compose";
  if (wantsHelp || ["help", "--help", "-h"].includes(command)) {
    terminal.out(helpFor(wantsHelp ? command : (values[0] ?? "")));
    return 0;
  }
  const expected: Record<string, string[]> = {
    agent: [],
    container: [],
    join: ["address", "key"],
    setup: [],
    job: ["id"],
    trial: ["version"],
    address: ["address"],
    repo: ["[address]"],
    key: [],
    leave: [],
    status: [],
    "check-disks": [],
    systems: ["[id]"],
    // Only the installation calls it, so the help doesn't have it.
    "separate-data": [],
    dens: [],
    version: [],
  };
  const isKnown = Object.hasOwn(expected, command);
  if (!isKnown && !isServiceCommand(command) && command !== "compose") {
    throw new Usage(usage);
  }
  if (!architecture) {
    throw new AgentProblem("This program doesn't know this processor.");
  }
  if (command === "version") {
    console.log(versionLine(agentVersion, architecture));
    return 0;
  }
  if (process.getuid?.() !== 0) {
    throw new AgentProblem(
      `Run this as root: sudo snakeden ${[command, ...values].join(" ")}`,
    );
  }
  if (command === "compose") return await compose(values);
  if (!isKnown) {
    return await runServiceCommand(command, values, { client, terminal });
  }
  const flags = flagsOf[command] ?? {};
  const { names, given } = readCommand(
    ...([command, values, expected[command]!, flags] as const),
  );
  const [first = "", second = ""] = names;
  const json = given.json === true;
  switch (command) {
    case "agent":
      return await runService();
    case "container":
      return await runContainer();
    case "join":
      return await joinHere(first, second, given.key === true);
    case "setup":
      return await setUpHere(given);
    case "job":
      return (await runJob(first, { jobs, machine })) ? 0 : 1;
    case "trial":
      return await finishUpdate(Number(first));
    case "address":
      return await changeAddress(first);
    case "repo":
      return await chooseRepo(names[0], json);
    case "key":
      return showPublicKey(json);
    case "status":
      return await showStatus(json);
    case "check-disks":
      return await checkDisks({
        ...{ run, terminal, json },
        temporary: backupLayoutOf(dataFolder).temporary,
      });
    case "systems":
      return await showSystems(names[0], json);
    case "separate-data":
      await separateData(run, debianPaths);
      return 0;
    case "dens":
      return await showDens(json);
    default: {
      // When this fails, everything stays, so that the same command can be run again.
      const complete = await leave(store, access, service);
      console.log(
        complete
          ? "This machine has left the den. If it's still in SnakeDen, remove it there as well."
          : "Some things are still on this machine, see above.",
      );
      return complete ? 0 : 1;
    }
  }
}

function compose([app, ...command]: string[]): Promise<number> {
  if (!app || app.startsWith("-") || command.length === 0) {
    throw new Usage("Usage: snakeden compose <app> <command>");
  }
  const { machineId } = requireJoined();
  const environment = process.env;
  return runCompose(
    { root: dataFolder, machine: machineId, environment, etc },
    ...([app, command] as const),
  );
}

endWithReader();
try {
  await endProgram(await main(process.argv.slice(2)));
} catch (error) {
  if (error instanceof Usage) {
    console.error(error.message);
    await endProgram(2);
  }
  console.error(error instanceof AgentProblem ? error.message : error);
  await endProgram(1);
}
