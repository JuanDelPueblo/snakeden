import { readFileSync } from "node:fs";
import { Connection, denAddress, sleep } from "./connection.ts";
import { join, Usage } from "./join.ts";
import {
  appsProblem,
  offeredPeripheryKey,
  needsRepair,
  peripheryVersion,
  removePeriphery,
  repairPeriphery,
  startPeriphery,
  updatePeriphery,
  usePeripheryKey,
} from "./periphery.ts";
import {
  type Architecture,
  architectures,
  type DiskReport,
  helperVersion,
  parseReport,
} from "./protocol.ts";
import { releaseKey } from "./release-key.ts";
import {
  programPath,
  updateProgram,
  versionLine,
  wentBack,
} from "./release.ts";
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

// Without a command and a terminal, it runs as the service. The unit in an image of a system starts it so.
// Exit codes: 1 when it failed, 2 for a wrong command, 3 when it joined but something is missing.
const usage = `Usage: snakeden-helper <command>

  join <address> <key>  Join a den, with the key from "Add machine"
  status                Show whether this machine is connected
  address <address>     Use another address of the same den
  leave                 Leave the den and remove this program
  version               Show the version of this program`;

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
  updatePeriphery: (step) => updatePeriphery(step),
  removePeriphery: () => removePeriphery(),
  async leave() {
    if (!(await leave(store))) throw new Error("Something is still here.");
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
  /** One for all reports, because it remembers what the disks said. */
  const reporter = createReporter(updater);
  const connection = new Connection({
    store,
    async readReport(findUpdates) {
      const found = await reporter.read({ findUpdates });
      disks = new Map(found.disks.map((disk) => [disk.id, disk]));
      return parseReport({
        ...found,
        helperVersion,
        architecture,
        periphery: await peripheryVersion(),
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
    runner: {
      ...jobRunner,
      async start(id) {
        await repairing;
        await jobRunner.start(id);
      },
    },
    machine: {
      ...machine,
      report: (findUpdates) => connection.sendReport(findUpdates),
      async testDisk(id, length) {
        const disk = disks.get(id);
        if (!disk) {
          throw new HelperProblem("This disk isn't in the machine anymore.");
        }
        await reporter.startDiskTest(disk.id, length);
      },
    },
    tell: (job) => connection.sendJob(job),
    finished: () =>
      connection
        .sendReport(false)
        .catch((error) => console.error("Couldn't report:", error)),
  });

  void keepRepairing(stopping.signal);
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

/** Ends an update of Periphery that a power failure or a restart has cut off. */
async function keepRepairing(signal: AbortSignal): Promise<void> {
  while (!signal.aborted) {
    // An update that is still running isn't one that was cut off.
    const isBusy = jobs.list().some(({ status }) => status === "running");
    if (needsRepair() && !isBusy) {
      // Docker may still be starting. The next round tries again.
      repairing = repairPeriphery().catch((error) =>
        console.error("Couldn't repair Periphery:", error),
      );
      await repairing;
    }
    await sleep(15_000, signal);
  }
}
let repairing: Promise<void> | undefined;

/** A command on the machine would otherwise take away what an update needs. */
async function waitForNoUpdate(): Promise<void> {
  for (const { id, kind, status } of jobs.list()) {
    if (kind !== "update-periphery" || status !== "running") continue;
    if (await jobRunner.isRunning(id)) {
      throw new HelperProblem(
        "Periphery is being updated. Run this again in a few minutes.",
      );
    }
  }
}

async function finishUpdate(version: number): Promise<number> {
  const connected = await runTrial(version);
  // The process of the job says the same, but a restart of the machine ends it.
  const job = jobs.list().findLast(({ kind }) => kind === "update-helper");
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

async function joinHere(address: string, secret: string): Promise<number> {
  if (!hasSystemd()) {
    throw new HelperProblem("This machine doesn't run systemd.");
  }
  await waitForNoUpdate();
  // It says so when it doesn't know the system, before the key is used.
  await updater();
  let linked = true;
  const code = await join(address, secret, {
    store,
    service: {
      stop: stopService,
      restart: restartService,
      install() {
        linked = placeProgram();
        return installService();
      },
      isConnected: async () => (await waitForConnection(30_000)) !== undefined,
    },
    periphery: {
      problem: appsProblem,
      offerKey: offeredPeripheryKey,
      useKey: usePeripheryKey,
      start: startPeriphery,
      remove: removePeriphery,
    },
  });
  if (!linked) console.log(`The program is at ${programPath}`);
  return code;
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

async function main([
  command = process.stdin.isTTY ? "" : "run",
  ...values
]: string[]): Promise<number> {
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
      return await joinHere(first, second);
    case "job":
      return (await runJob(first, { jobs, machine })) ? 0 : 1;
    case "trial":
      return await finishUpdate(Number(first));
    case "address":
      return await changeAddress(first);
    case "status":
      return await showStatus();
    default: {
      // When this fails, everything stays, so that the same command can be run again.
      await waitForNoUpdate();
      await removePeriphery();
      const complete = await leave(store);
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
