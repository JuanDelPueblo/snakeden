import { readFileSync } from "node:fs";
import {
  Connection,
  denAddress,
  type Line,
  LineProblem,
  openLine,
} from "./connection.ts";
import { peripheryKey, removePeriphery, startPeriphery } from "./periphery.ts";
import {
  type Architecture,
  architectures,
  type DenMessage,
  type DiskReport,
  helperVersion,
  parseDenMessage,
  parseReport,
} from "./protocol.ts";
import { releaseKey } from "./release-key.ts";
import { programPath, updateProgram, versionLine } from "./release.ts";
import { createReporter } from "./report.ts";
import { type Machine, Requests, runJob } from "./requests.ts";
import {
  cannotRun,
  hasSystemd,
  installService,
  jobRunner,
  leave,
  placeProgram,
  readStatus,
  restartMachine,
  restartService,
  runTrial,
  serviceIsRunning,
  stopService,
  trial,
  waitForConnection,
  writeStatus,
} from "./service.ts";
import { addressesOf, JobStore, Store } from "./store.ts";
import { HelperProblem, type SystemUpdater } from "./system.ts";
import { chooseUpdater } from "./updater.ts";

const usage = `Usage: snakeden-helper <command>

  join <address> <key>  Join a den, with the key from "Add machine"
  status                Show whether this machine is connected
  address <address>     Use another address of the same den
  leave                 Leave the den and remove this program
  version               Show the version of this program`;

/** Exit codes: 1 when it failed, 2 for a wrong command, 3 when it joined but something is missing. */
class Usage extends Error {}

const store = new Store();
const jobs = new JobStore();
const architecture = architectures.find((one) => one === process.arch) as
  Architecture | undefined;

let chosen: Promise<SystemUpdater> | undefined;
/** Asks again when it failed, because a tool may only be busy. */
function updater(): Promise<SystemUpdater> {
  return (chosen ??= chooseUpdater().catch((error: unknown) => {
    chosen = undefined;
    throw error;
  }));
}

function onlyInService(): never {
  throw new Error("Only the service does this.");
}
/** What both the service and the process of a job can do. */
const machine: Machine = {
  bootId: readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(),
  updater,
  report: onlyInService,
  testDisk: onlyInService,
  restart: restartMachine,
  async replaceProgram(program, step) {
    const state = store.read();
    if (!state) throw new HelperProblem("This machine hasn't joined a den.");
    const options = {
      path: programPath,
      addresses: addressesOf(state),
      releaseKey,
      version: helperVersion,
      architecture: architecture!,
      trial,
    };
    await updateProgram(program, options, step);
  },
  async leave() {
    if (!(await leave(store, removePeriphery))) process.exitCode = 1;
  },
};

async function runService(): Promise<number> {
  const stopping = new AbortController();
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(signal, () => stopping.abort());
  }
  // One forgotten error shouldn't end the connection.
  process.on("unhandledRejection", (error) =>
    console.error("An error was not handled:", error),
  );

  /** What the den may name. Only the ids that come from here go on to the disks. */
  let disks = new Map<string, DiskReport>();
  const reporter = async () => createReporter(await updater());
  const connection = new Connection({
    store,
    async readReport(findUpdates) {
      const found = await (await reporter()).read({ findUpdates });
      disks = new Map(found.disks.map((disk) => [disk.id, disk]));
      return parseReport({
        ...found,
        helperVersion,
        architecture,
        jobs: requests.list(),
      });
    },
    receive: (id, request, arrival) =>
      void requests.receive(id, request, arrival),
    changed(address) {
      try {
        const connected = address !== undefined;
        writeStatus({ version: helperVersion, connected, address });
      } catch (error) {
        console.error("Couldn't write down the state of the line:", error);
      }
    },
  });
  const requests = new Requests({
    jobs,
    runner: jobRunner,
    machine: {
      ...machine,
      report: (findUpdates) => connection.sendReport(findUpdates),
      async testDisk(id, length) {
        const disk = disks.get(id);
        if (!disk) {
          throw new HelperProblem("This disk isn't in the machine anymore.");
        }
        await (await reporter()).startDiskTest(disk.id, length);
      },
    },
    tell: (job) => connection.sendJob(job),
    finished: () =>
      void connection
        .sendReport(false)
        .catch((error) => console.error("Couldn't report:", error)),
  });

  try {
    const watching = requests.watch(stopping.signal);
    await connection.keep(stopping.signal);
    await watching;
    return 0;
  } catch (error) {
    if (!(error instanceof HelperProblem)) throw error;
    console.error(error.message);
    return cannotRun;
  }
}

async function join(address: string, secret: string): Promise<number> {
  const given = denAddress(address);
  if (!given) {
    throw new Usage(
      "The address must start with https:// and have nothing after the name, for example https://den.example.com.",
    );
  }
  const [, key, denKey] =
    /^([\w-]{43})\.([\w-]{43})$/.exec(secret) ?? ([] as undefined[]);
  if (!key || !denKey) {
    throw new Usage(
      'The key isn\'t complete. Copy the whole command from "Add machine" again.',
    );
  }
  if (!hasSystemd()) {
    throw new HelperProblem("This machine doesn't run systemd.");
  }
  // It says so when it doesn't know the system, before the key is used.
  await updater();

  const keys = store.keysFor(key);
  type Joined = Extract<DenMessage, { type: "joined" }>;
  const joined = Promise.withResolvers<Joined>();
  console.log(`Connecting to ${given}`);
  let line: Line;
  try {
    line = await openLine({
      address: given,
      greeting: {
        kind: "join",
        key,
        keys,
        denKey,
        peripheryKey: await peripheryKey(),
      },
      receive(value) {
        const message = parseDenMessage(value);
        if (message.type === "joined") joined.resolve(message);
      },
    });
  } catch (error) {
    if (error instanceof LineProblem && error.refused) {
      throw new HelperProblem(`The den refused this machine: ${error.message}`);
    }
    throw error;
  }
  const told = denAddress(line.url);
  // One from an earlier time would otherwise go on with its old keys.
  await stopService();
  store.save({
    addresses: [...new Set([told ?? given, given])],
    given,
    machineId: line.machineId,
    denKey,
    keys,
  });
  console.log("Joined. Waiting for the den to prepare this machine.");
  const answer = await Promise.race([
    joined.promise,
    line.closed.then((reason) => new HelperProblem(reason)),
    Bun.sleep(5 * 60_000).then(
      () => new HelperProblem("The den took too long."),
    ),
  ]);
  // The service may only connect afterwards, because the den accepts one line for each machine.
  line.close("Joined.");

  let complete = true;
  const failed = (problem: string) => {
    complete = false;
    console.error(problem);
  };
  if (answer instanceof HelperProblem) {
    failed(
      `${answer.message} Apps can't run here yet. Run the same command again within 30 minutes.`,
    );
  } else if (answer.access) {
    console.log("Starting Periphery");
    try {
      await startPeriphery(answer.access);
    } catch (error) {
      failed(
        `Couldn't start Periphery, so apps can't run here yet: ${error instanceof HelperProblem ? error.message : String(error)}\nRun the same command again within 30 minutes.`,
      );
    }
  } else {
    console.log(`Apps can't run here. ${answer.problem ?? ""}`.trim());
  }

  const linked = placeProgram();
  await installService();
  if (await waitForConnection(30_000)) {
    console.log("This machine is connected.");
  } else {
    failed(
      'The service hasn\'t connected yet. See "journalctl -u snakeden-helper".',
    );
  }
  if (!linked) console.log(`The program is at ${programPath}`);
  return complete ? 0 : 3;
}

async function changeAddress(address: string): Promise<number> {
  const given = denAddress(address);
  if (!given) {
    throw new Usage(
      "The address must start with https:// and have nothing after the name.",
    );
  }
  const state = store.read();
  if (!state) throw new HelperProblem("This machine hasn't joined a den.");
  const before = state.addresses.find((one) => one !== given);
  store.save({
    ...state,
    given,
    addresses: before ? [given, before] : [given],
  });
  await restartService();
  const connected = await waitForConnection(40_000);
  if (connected) {
    console.log(`Connected to ${connected}`);
    return 0;
  }
  console.error(
    'Saved, but the den hasn\'t answered yet. See "journalctl -u snakeden-helper".',
  );
  return 1;
}

async function showStatus(): Promise<number> {
  const state = store.read();
  if (!state) {
    console.log("This machine hasn't joined a den.");
    return 1;
  }
  const status = (await serviceIsRunning()) ? readStatus() : undefined;
  console.log(`Machine: ${state.machineId}`);
  console.log(`Den: ${addressesOf(state).join(", ")}`);
  console.log(`Version: ${status?.version ?? helperVersion}`);
  console.log(
    status?.connected
      ? `Connected to ${status.address}`
      : 'Not connected. See "journalctl -u snakeden-helper".',
  );
  for (const job of jobs.list()) {
    if (job.status === "running") {
      console.log(`Running: ${job.kind}${job.step ? `, ${job.step}` : ""}`);
    }
  }
  return status?.connected ? 0 : 1;
}

async function main([command, ...values]: string[]): Promise<number> {
  const [first = "", second = ""] = values;
  const expected: Record<string, number> = {
    run: 0,
    join: 2,
    job: 1,
    trial: 1,
    address: 1,
    leave: 0,
    status: 0,
    version: 0,
  };
  if (
    command === undefined ||
    !Object.hasOwn(expected, command) ||
    values.length !== expected[command]
  ) {
    throw new Usage(usage);
  }
  if (!architecture) {
    throw new HelperProblem("This program doesn't know this processor.");
  }
  if (command === "version") {
    console.log(versionLine(helperVersion, architecture));
    return 0;
  }
  if (process.getuid?.() !== 0) {
    throw new HelperProblem(
      `Run this as root: sudo snakeden-helper ${command}`,
    );
  }
  switch (command) {
    case "run":
      return await runService();
    case "join":
      return await join(first, second);
    case "job":
      return (await runJob(first, { jobs, machine })) ? 0 : 1;
    case "trial":
      await runTrial(Number(first));
      return 0;
    case "address":
      return await changeAddress(first);
    case "status":
      return await showStatus();
    default: {
      const complete = await leave(store, removePeriphery);
      console.log(
        complete
          ? "This machine has left the den. If it's still in SnakeDen, remove it there as well."
          : "Some things are still on this machine, see above.",
      );
      return complete ? 0 : 1;
    }
  }
}

try {
  process.exit(await main(process.argv.slice(2)));
} catch (error) {
  if (error instanceof Usage) {
    console.error(error.message);
    process.exit(2);
  }
  console.error(error instanceof HelperProblem ? error.message : error);
  process.exit(1);
}
