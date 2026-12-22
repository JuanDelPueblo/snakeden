import type { Database } from "bun:sqlite";
import {
  type DataDriver,
  Problem,
  type Progress,
  type Report,
  type VmsDriver,
} from "../../core/drivers.ts";
import { logError } from "../../core/log.ts";
import type { VmAction } from "../../core/types.ts";
import { createData } from "./data.ts";
import { createReader, statistics } from "./reader.ts";
import {
  AnswerLate,
  connect,
  ConnectionLost,
  login,
  LoginRefused,
  type Rpc,
} from "./rpc.ts";
import { socketUrl } from "./socket.ts";
import { changeVm, type Link, type VmPace } from "./vms.ts";

export type TrueNasOptions = {
  machine: { id: string; name: string };
  url: string;
  /** The TrueNAS user that owns the key. Default "snakeden". */
  username?: string;
  key: string;
  /** Accept exactly this certificate. Without it, only one from a public authority. */
  certificateSha256?: string;
  /** Remembers since when a backup is stuck. */
  database: Database;
};

/** Only tests change these. */
type Pace = VmPace & {
  refreshEveryMs: number;
  /** The first pause between two tries. It doubles up to `longestRetryMs`. */
  retryMs: number;
  longestRetryMs: number;
  /** The pause after a refused login, which trying again soon would not fix. */
  refusedRetryMs: number;
  /** How long to collect events before reading again. */
  settleMs: number;
};

const realPace: Pace = {
  refreshEveryMs: 5 * 60_000,
  retryMs: 1000,
  longestRetryMs: 60_000,
  refusedRetryMs: 15 * 60_000,
  settleMs: 1000,
  lookEveryMs: 3000,
  reconnectMs: 2 * 60_000,
  startMs: 30_000,
  stopMarginMs: 15_000,
  answerMs: 180_000,
};

/** A connection that lasted this long worked, so the next pause starts short again. */
const steadyMs = 60_000;

export function trueNasDriver(
  options: TrueNasOptions,
  pace: Pace = realPace,
): VmsDriver & DataDriver {
  const { machine, key, username = "snakeden", database } = options;
  const id = `truenas:${machine.id}`;
  const target = {
    name: machine.name,
    url: socketUrl(options.url),
    certificateSha256: options.certificateSha256,
  };

  let rpc: Rpc | null = null;
  let nextRpc = Promise.withResolvers<Rpc>();
  let refreshVms: (() => Promise<void>) | null = null;

  function setRpc(value: Rpc | null) {
    rpc = value;
    if (value) nextRpc.resolve(value);
    else nextRpc = Promise.withResolvers<Rpc>();
  }

  async function run(report: Report, signal: AbortSignal): Promise<void> {
    const reader = createReader(id, machine, username, database, report);
    report({ connection: { state: "connecting" } });

    let failures = 0;
    while (!signal.aborted) {
      const startedAt = Date.now();
      let refused = false;
      try {
        await follow(reader, report, signal);
      } catch (error) {
        if (signal.aborted) return;
        refused = error instanceof LoginRefused;
        const problem =
          error instanceof ConnectionLost
            ? `The connection to ${machine.name} was lost.`
            : error instanceof Problem
              ? error.message
              : error instanceof AnswerLate
                ? `${machine.name} takes too long to answer. Restart it if this lasts.`
                : `${machine.name} gave an answer that SnakeDen doesn't understand. Check for an update of SnakeDen.`;
        if (!(error instanceof ConnectionLost || error instanceof Problem)) {
          logError(`An answer from ${id} couldn't be understood`, error);
        }
        report({ connection: { state: "failed", problem } });
      }
      if (Date.now() - startedAt > steadyMs) failures = 0;
      const pause = refused
        ? pace.refusedRetryMs
        : Math.min(pace.longestRetryMs, pace.retryMs * 2 ** failures++);
      await sleep(pause * (0.75 + Math.random() / 4), signal);
    }
  }

  /** Keeps one connection up to date. Always ends with an error, or when `signal` aborts. */
  async function follow(
    reader: ReturnType<typeof createReader>,
    report: Report,
    signal: AbortSignal,
  ): Promise<void> {
    const connection = await connect(target, signal);
    const over = Promise.withResolvers<never>();
    over.promise.catch(() => {});
    connection.closed.then(() => over.reject(new ConnectionLost()));
    const timers = new Map<string, Timer>();
    const guard = (work: Promise<void>) => void work.catch(over.reject);

    try {
      await login(connection.call, machine.name, username, key);
      reader.setOnline();

      // Subscribing comes first, so that no change falls between reading and listening.
      const onChange = (part: "vms" | "storage" | "alerts") => () => {
        if (timers.has(part)) return;
        const timer = setTimeout(() => {
          timers.delete(part);
          guard(reader.refresh(connection.call, [part]));
        }, pace.settleMs);
        timers.set(part, timer);
      };
      await Promise.all([
        connection.subscribe("vm.query", onChange("vms")),
        connection.subscribe("pool.query", onChange("storage")),
        connection.subscribe("alert.list", onChange("alerts")),
        connection.subscribe(statistics, reader.readStatistics),
      ]);
      await reader.readAll(connection.call);

      refreshVms = () => reader.refresh(connection.call, ["vms"]);
      setRpc(connection);
      report({ connection: { state: "connected" } });
      timers.set(
        "all",
        setInterval(
          () => guard(reader.readAll(connection.call)),
          pace.refreshEveryMs,
        ),
      );
      await over.promise;
    } finally {
      for (const timer of timers.values()) clearTimeout(timer);
      if (rpc === connection) setRpc(null);
      refreshVms = null;
      connection.close();
    }
  }

  const link: Link = {
    current: () => rpc,
    wait: (ms) =>
      rpc
        ? Promise.resolve(rpc)
        : Promise.race([nextRpc.promise, Bun.sleep(ms).then(() => null)]),
  };

  return {
    id,
    name: `Storage on ${machine.name}`,
    run,
    dataOf: machine.id,
    ...createData({
      link,
      machine: machine.name,
      username,
      renewLogin: (call) => login(call, machine.name, username, key),
      pace,
    }),
    async changeVm(vmId: string, action: VmAction, progress: Progress) {
      if (!vmId.startsWith(`${machine.id}/`)) {
        throw new Problem(`${machine.name} has no such VM.`, 404);
      }
      try {
        await changeVm({
          link,
          machine: machine.name,
          name: vmId.slice(machine.id.length + 1),
          action,
          progress,
          pace,
        });
      } finally {
        // The screen should already show the new state when the action ends.
        await refreshVms?.().catch(() => {});
      }
    },
  };
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
  });
}
