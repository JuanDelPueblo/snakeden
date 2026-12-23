import { readFileSync } from "node:fs";
import { bootcUpdater } from "./bootc.ts";
import { Connection, denAddress } from "./connection.ts";
import { join, Usage } from "./join.ts";
import {
  type Architecture,
  architectures,
  type DiskReport,
  agentVersion,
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
  installService,
  jobRunner,
  leave,
  readStatus,
  restartMachine,
  restartService,
  runsSnakeDen,
  runTrial,
  serviceIsRunning,
  stopService,
  trial,
  waitForConnection,
  writeStatus,
} from "./service.ts";
import { addressesOf, JobStore, Store } from "./store.ts";
import { AgentProblem } from "./system.ts";

// Exit codes: 1 when it failed, 2 for a wrong command.
const usage = `Usage: snakeden <command>

  join <address> <key>  Join a den, with the key from "Add machine"
  status                Show whether this machine is connected
  address <address>     Use another address of the same den
  leave                 Leave the den and remove this program
  version               Show the version of this program`;

const store = new Store();
const jobs = new JobStore();
const architecture = architectures.find((one) => one === process.arch) as
  Architecture | undefined;

const updater = bootcUpdater();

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
    if (!state) throw new AgentProblem("This machine hasn't joined a den.");
    const options = {
      path: programPath,
      addresses: addressesOf(state),
      releaseKey,
      version: agentVersion,
      architecture: architecture!,
      trial,
    };
    await updateProgram(program, options, step);
  },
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
        agentVersion,
        architecture,
        jobs: requests.list(),
      });
    },
    receive: (id, request, arrival) =>
      void requests.receive(id, request, arrival),
    changed(address) {
      try {
        const connected = address !== undefined;
        writeStatus({ version: agentVersion, connected, address });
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
          throw new AgentProblem("This disk isn't in the machine anymore.");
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

  try {
    const watching = requests.watch(stopping.signal);
    await connection.keep(stopping.signal);
    await watching;
    return 0;
  } catch (error) {
    if (!(error instanceof AgentProblem)) throw error;
    console.error(error.message);
    return cannotRun;
  }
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

function joinHere(address: string, secret: string): Promise<number> {
  if (!runsSnakeDen()) {
    throw new AgentProblem(
      "This machine doesn't run SnakeDen's system. Install that first.",
    );
  }
  return join(address, secret, {
    store,
    service: {
      stop: stopService,
      restart: restartService,
      install: installService,
      isConnected: async () => (await waitForConnection(30_000)) !== undefined,
    },
  });
}

async function changeAddress(address: string): Promise<number> {
  const given = denAddress(address);
  if (!given) {
    throw new Usage(
      "The address must start with https:// and have nothing after the name.",
    );
  }
  const state = store.read();
  if (!state) throw new AgentProblem("This machine hasn't joined a den.");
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
    'Saved, but the den hasn\'t answered yet. See "journalctl -u snakeden-agent".',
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
  console.log(`Version: ${status?.version ?? agentVersion}`);
  console.log(
    status?.connected
      ? `Connected to ${status.address}`
      : 'Not connected. See "journalctl -u snakeden-agent".',
  );
  for (const job of jobs.list()) {
    if (job.status === "running") {
      console.log(`Running: ${job.kind}${job.step ? `, ${job.step}` : ""}`);
    }
  }
  return status?.connected ? 0 : 1;
}

async function main([command = "", ...values]: string[]): Promise<number> {
  const [first = "", second = ""] = values;
  const expected: Record<string, number> = {
    agent: 0,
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
    throw new AgentProblem("This program doesn't know this processor.");
  }
  if (command === "version") {
    console.log(versionLine(agentVersion, architecture));
    return 0;
  }
  if (process.getuid?.() !== 0) {
    throw new AgentProblem(`Run this as root: sudo snakeden ${command}`);
  }
  switch (command) {
    case "agent":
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
  console.error(error instanceof AgentProblem ? error.message : error);
  process.exit(1);
}
