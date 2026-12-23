import type { OwnState } from "../../agent/protocol.ts";
import type { DriverUpdate } from "../../core/drivers.ts";
import type {
  ConfigChange,
  Machine,
  Pool,
  RunState,
  Vm,
  VmAction,
} from "../../core/types.ts";
import { exportId, snapshotId } from "./report.ts";
import { describeSchedule } from "../../config/schedule-words.ts";
import { Traffic } from "./traffic.ts";

type ReportedVm = OwnState["vms"][number];

/** Translates what the agent says about the machine itself into what the den shows. */
export function describeOwn(
  machineId: string,
  { shares, exports, snapshots, vms }: OwnState,
  traffic = new Traffic(),
): Required<Pick<DriverUpdate, "vms" | "shares" | "snapshots">> {
  const idOf = (name: string) => `${machineId}/${name}`;
  return {
    vms: vms.map((vm) => describeVm(machineId, vm, traffic)),
    shares: [
      ...shares.map(({ name, path, users, writers, isWritable, problem }) => ({
        ...{ id: idOf(`share ${name}`), machineId, name, path },
        ...{ clients: users, writers: writers ?? (isWritable ? users : []) },
        ...(problem && { problem }),
      })),
      ...exports.map((one) => {
        const { path, client, clients = [client], isReadOnly, problem } = one;
        return {
          ...{ id: idOf(`export ${exportId(one)}`), machineId, path, clients },
          ...{
            writers: isReadOnly ? [] : clients,
            ...(problem && { problem }),
          },
        };
      }),
    ],
    snapshots: snapshots.map((one) => ({
      ...{ id: idOf(snapshotId(one)), machineId, folder: one.dataset },
      ...{ schedule: describeSchedule(one.schedule), keep: one.keep },
      ...(one.lastAt && { lastAt: one.lastAt }),
      ...(one.nextAt && { nextAt: one.nextAt }),
      ...(one.problem && { problem: one.problem }),
    })),
  };
}

const vmStates: Record<ReportedVm["state"], RunState> = {
  running: "running",
  stopped: "stopped",
  failed: "unhealthy",
  missing: "unknown",
  unknown: "unknown",
};
const vmActions: Record<ReportedVm["state"], VmAction[]> = {
  running: ["stop", "restart"],
  stopped: ["start"],
  failed: ["stop", "restart"],
  missing: [],
  unknown: [],
};

export const vmIdOf = (machineId: string, { name }: Pick<ReportedVm, "name">) =>
  `${machineId}/${name}`;

function describeVm(machineId: string, vm: ReportedVm, traffic: Traffic): Vm {
  const {
    name,
    state,
    cpus,
    memory,
    autostart,
    problem,
    address,
    states,
    disk,
    network,
  } = vm;
  const why =
    problem ??
    (state === "missing"
      ? "This VM isn't on the machine anymore."
      : state === "failed"
        ? "This VM has stopped by itself because of an error."
        : undefined);
  return {
    ...{ id: vmIdOf(machineId, vm), machineId, name, cpus },
    state: vmStates[state],
    memoryBytes: memory * 2 ** 20,
    startsWithMachine: autostart,
    ...(address && { address }),
    ...(network && {
      network: {
        ...network,
        cards: network.cards.map((card) => {
          const moved = state === "running" && traffic.of(name, card.mac);
          return { ...card, ...(moved && { traffic: moved }) };
        }),
      },
    }),
    ...{ ...(states && { states }), ...(disk && { disk }) },
    actions: vmActions[state],
    ...(why && { problem: why }),
  };
}

/** What only the page of the machine shows. */
export function describeSelf(
  machineId: string,
  { ups, failed, dns }: OwnState,
): Pick<Machine, "ups" | "failedChanges" | "dns"> {
  if (!dns) return { ups, failedChanges: failed, dns };
  const { app, ...rest } = dns;
  return {
    ...{ ups, failedChanges: failed },
    dns: { ...rest, appId: `${machineId}/${app}` },
  };
}

/** Pools that machine.toml names and the machine doesn't have. Nothing else would show that they're gone. */
export const missingPools = (
  machineId: string,
  { missingPools }: OwnState,
  pools: Pool[],
): Pool[] =>
  missingPools
    .filter((name) => !pools.some((pool) => pool.name === name))
    .map((name) => ({
      ...{ id: `${machineId}/${name}`, machineId, name },
      condition: "failed",
      problem: `Pool ${name} is missing`,
      advice: "Check that its disks are connected.",
      usage: { usedBytes: 0, totalBytes: 0 },
      ...{ toleratesFailures: 0, disks: [], contents: [] },
    }));

/** What differs between the machine and its machine.toml, one entry for each thing that would be done. */
export function ownChanges({ look, failed }: OwnState): ConfigChange[] {
  if (!look) return [];
  return look.changes.map(({ title, details, warning }, index) => {
    const before = failed?.changes.find((one) => one.title === title);
    return {
      // The id of the look names all of them together, so whoever agrees to one agrees to these.
      id: `${look.id} ${index}`,
      kind: "machine",
      title,
      ...(details && { details }),
      ...(warning && { warning }),
      ...(before && { problem: `This went wrong before. ${before.problem}` }),
    };
  });
}
