import { Problem, type Progress } from "../../core/drivers.ts";
import type { RunState, Vm, VmAction } from "../../core/types.ts";
import {
  AnswerLate,
  type Call,
  ConnectionLost,
  type Rpc,
  RpcError,
} from "./rpc.ts";
import { cleanReason, duration, gigabytes } from "./words.ts";

/** The parts of a `vm.query` entry that matter here (VMEntry in api/v25_10_0/vm.py). */
export type VmReply = {
  id: number;
  name: string;
  vcpus: number;
  cores: number;
  threads: number;
  /** In mebibytes. */
  memory: number;
  autostart: boolean;
  /** In seconds. */
  shutdown_timeout: number;
  status: { state: string };
};

/** Without `select`, the reply contains the passwords of the displays. */
const fields = [
  "id",
  "name",
  "vcpus",
  "cores",
  "threads",
  "memory",
  "autostart",
  "shutdown_timeout",
  "status",
];

export async function readVms(
  call: Call,
  filters: unknown[] = [],
): Promise<VmReply[]> {
  return call<VmReply[]>("vm.query", [filters, { select: fields }]);
}

/** `VMSupervisor.status` in plugins/vm/supervisor/supervisor.py, or "ERROR" without virtualization. */
const states: Record<string, [RunState, VmAction[]]> = {
  RUNNING: ["running", ["stop", "restart"]],
  STOPPED: ["stopped", ["start"]],
  // Paused from TrueNAS. It does no work, and "start" lets it go on.
  SUSPENDED: ["stopped", ["start"]],
};

export function translateVm(vm: VmReply, machineId: string): Vm {
  const [state, actions] = states[vm.status.state] ?? ["unknown", []];
  return {
    id: `${machineId}/${vm.name}`,
    machineId,
    name: vm.name,
    state,
    cpus: vm.vcpus * vm.cores * vm.threads,
    memoryBytes: vm.memory * 1024 ** 2,
    startsWithMachine: vm.autostart,
    actions,
  };
}

/** How long an action waits between looks, and for a lost connection. Tests use shorter times. */
export type VmPace = {
  lookEveryMs: number;
  reconnectMs: number;
  startMs: number;
  /** On top of the time that TrueNAS gives the guest. */
  stopMarginMs: number;
  /** How long TrueNAS may take to answer a change. */
  answerMs: number;
};

/** The connection that comes and goes while an action runs. */
export type Link = {
  current(): Rpc | null;
  /** Resolves with the next working connection, or null when none came in time. */
  wait(ms: number): Promise<Rpc | null>;
};

export async function changeVm(options: {
  link: Link;
  machine: string;
  name: string;
  action: VmAction;
  progress: Progress;
  pace: VmPace;
}): Promise<void> {
  const { link, machine, name, action, progress, pace } = options;
  if (!link.current()) {
    throw new Problem(
      `${machine} can't be reached right now. Try again when it's back.`,
      503,
    );
  }

  /** Reads through a lost connection. Only for calls that change nothing. */
  async function read<Result>(
    ask: (call: Call) => Promise<Result>,
  ): Promise<Result> {
    for (;;) {
      const lost = !link.current();
      if (lost) progress.step(`Waiting for the connection to ${machine}`);
      const rpc = await link.wait(pace.reconnectMs);
      if (!rpc) {
        throw new Problem(
          `The connection to ${machine} was lost. Check whether ${name} is running before you try again.`,
        );
      }
      if (lost) progress.step(`Checking on ${name}`);
      try {
        return await ask(rpc.call);
      } catch (error) {
        if (!(error instanceof ConnectionLost)) throw explain(error);
      }
    }
  }

  async function look(): Promise<VmReply> {
    const [vm] = await read((call) => readVms(call, [["name", "=", name]]));
    if (!vm) throw new Problem(`${machine} no longer has ${name}.`, 404);
    return vm;
  }

  /** Sends a change exactly once. Answers "lost" when nobody knows whether it arrived. */
  async function send<Result>(
    method: string,
    params: unknown[],
  ): Promise<Result | "lost"> {
    try {
      const rpc = link.current();
      if (!rpc) throw new ConnectionLost();
      return await rpc.call<Result>(method, params, pace.answerMs);
    } catch (error) {
      if (error instanceof ConnectionLost || error instanceof AnswerLate) {
        return "lost";
      }
      throw explain(error);
    }
  }

  function explain(error: unknown): unknown {
    if (!(error instanceof RpcError)) return error;
    if (error instanceof AnswerLate) {
      return new Problem(
        `${machine} takes too long to answer. Check whether ${name} is running before you try again.`,
        504,
      );
    }
    return new Problem(
      `${name} couldn't ${action}. ${cleanReason(error.message)}`,
      502,
      { cause: error },
    );
  }

  async function stop() {
    const vm = await look();
    if (vm.status.state === "STOPPED") return;
    if (vm.status.state !== "RUNNING") {
      throw new Problem(`${name} is paused. Start it first.`, 409);
    }

    progress.step(`Asking ${name} to shut down`);
    // Never `force_after_timeout`: cutting the power can damage the guest's data.
    const sent = await send<number | null>("vm.stop", [
      vm.id,
      { force: false, force_after_timeout: false },
    ]);
    const job = sent === "lost" ? await findStop(vm.id) : sent;

    // TrueNAS calls the job a success even when the guest ignored the request
    // (`stop` in plugins/vm/supervisor/supervisor.py), so only the state counts.
    const deadline =
      Date.now() + vm.shutdown_timeout * 1000 + pace.stopMarginMs;
    for (;;) {
      const finished = Date.now() > deadline || (await isFinished(job));
      if ((await look()).status.state === "STOPPED") return;
      if (finished) break;
      await Bun.sleep(pace.lookEveryMs);
    }
    throw new Problem(
      `${name} didn't shut down within ${duration(vm.shutdown_timeout * 1000)} and is still running. Shut it down from inside, or try again.`,
      504,
    );
  }

  /** Looks for the job of a request whose answer got lost. */
  async function findStop(id: number): Promise<number | null> {
    const jobs = await read((call) =>
      call<{ id: number; arguments: unknown[] }[]>("core.get_jobs", [
        [
          ["method", "=", "vm.stop"],
          ["state", "in", ["WAITING", "RUNNING"]],
        ],
        { select: ["id", "arguments"] },
      ]),
    );
    const job = jobs.find((entry) => entry.arguments[0] === id);
    if (job) return job.id;
    if ((await look()).status.state !== "RUNNING") return null;
    throw new Problem(
      `${machine} stopped answering before ${name} could shut down. Try again.`,
    );
  }

  async function isFinished(job: number | null): Promise<boolean> {
    if (job === null) return true;
    const [entry] = await read((call) =>
      call<{ state: string; error: string | null }[]>("core.get_jobs", [
        [["id", "=", job]],
        { select: ["state", "error"] },
      ]),
    );
    if (entry?.state === "FAILED") {
      throw explain(new RpcError(entry.error ?? ""));
    }
    // TrueNAS forgets jobs when it restarts. Then only the deadline ends the wait.
    return entry !== undefined && !["WAITING", "RUNNING"].includes(entry.state);
  }

  async function start(overcommit: boolean) {
    const vm = await look();
    if (vm.status.state === "RUNNING") return;

    progress.step(`Starting ${name}`);
    let sent: unknown;
    if (vm.status.state === "SUSPENDED") {
      sent = await send("vm.resume", [vm.id]);
    } else {
      try {
        sent = await send("vm.start", [vm.id, { overcommit }]);
      } catch (error) {
        const cause = error instanceof Problem ? error.cause : null;
        // `_set_guest_vmemory` in plugins/vm/memory.py
        if (cause instanceof RpcError && cause.errname === "ENOMEM") {
          throw new Problem(
            `${name} needs ${gigabytes(vm.memory * 1024 ** 2)} of memory, and ${machine} doesn't have that much free. Stop another virtual machine or an app, then try again.`,
            409,
          );
        }
        throw error;
      }
    }

    const deadline = Date.now() + pace.startMs;
    while ((await look()).status.state !== "RUNNING") {
      if (Date.now() > deadline) {
        throw new Problem(
          sent === "lost"
            ? `${machine} stopped answering before ${name} could start. Try again.`
            : `${name} stopped right after it started. Look at its display on the TrueNAS page.`,
        );
      }
      await Bun.sleep(pace.lookEveryMs);
    }
  }

  if (action === "start") return start(false);
  await stop();
  if (action === "restart") {
    // TrueNAS has its own `vm.restart`, but that cuts the power when the guest is slow. Like it, this
    // may shrink the file cache, because the machine had room for this memory a moment ago.
    await start(true);
  }
}
