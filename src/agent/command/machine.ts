import type { OwnState } from "../protocol.ts";
import { AgentProblem } from "../system.ts";
import { askGit, carryOut, type Options } from "./apps.ts";
import { table, timeWords } from "./table.ts";

/** Without a way to Git, what the machine has read last still counts. */
async function lookAtMachine(options: Options): Promise<OwnState> {
  try {
    return (await askGit(options, { looksAtMachine: true })).machine;
  } catch (error) {
    if (!(error instanceof AgentProblem)) throw error;
    options.terminal.error(error.message);
    return (await options.client.requireState()).machine;
  }
}

/** Shows what differs from Git, and what the machine does for others. */
export async function showMachine(options: Options): Promise<number> {
  const { terminal, json } = options;
  const machine = await lookAtMachine(options);
  if (json) {
    terminal.out(JSON.stringify(machine));
    return 0;
  }
  const { missingPools, shares, exports, snapshots, ups } = machine;
  const parts = [
    describeLook(machine),
    missingPools
      .map((pool) => `The pool ${pool} is missing. Check its disks.`)
      .join("\n"),
    ...(ups ? [describeUps(ups)] : []),
    section(
      ["SHARE", "FOLDER", "OVER", "FOR", ""],
      [
        ...shares.map((share) => [
          ...[share.name, share.path, "SMB", describeUsers(share)],
          share.problem ? "Off" : "On",
        ]),
        ...exports.map(({ path, client, isReadOnly, problem }) => [
          ...[path.split("/").at(-1)!, path, "NFS"],
          `${isReadOnly ? "only reads: " : ""}${client}`,
          problem ? "Off" : "On",
        ]),
      ],
    ),
    [...new Set([...shares, ...exports].flatMap((one) => one.problem ?? []))]
      .map((problem) => `Off because: ${problem}`)
      .join("\n"),
    section(
      ["SNAPSHOTS OF", "KEEPS", "LAST", "NEXT"],
      snapshots.map(({ dataset, keep, lastAt, nextAt, problem }) => [
        ...[dataset, String(keep)],
        problem ? "Failed" : lastAt ? timeWords(lastAt) : "Never",
        nextAt ? timeWords(nextAt) : "",
      ]),
    ),
    snapshots.flatMap(({ problem }) => problem ?? []).join("\n"),
  ];
  terminal.out(parts.filter(Boolean).join("\n\n"));
  return 0;
}

/** Such as "sam, ada; only reads: kids". */
function describeUsers({
  users,
  writers = [],
}: OwnState["shares"][number]): string {
  const readers = users.filter((user) => !writers.includes(user));
  const words = readers.length === 1 ? "only reads" : "only read";
  return [
    writers.join(", "),
    readers.length > 0 && `${words}: ${readers.join(", ")}`,
  ]
    .filter(Boolean)
    .join("; ");
}

const section = (head: string[], rows: string[][]) =>
  rows.length > 0 ? table([head, ...rows]) : "";

function describeLook(machine: OwnState): string {
  const { look, problem, failed, trial } = machine;
  if (!look) return problem ?? "The machine is still being looked at.";
  const { changes, problems } = look;
  const lines =
    changes.length === 0
      ? ["This machine is as Git has it."]
      : [
          look.isOnlyShown
            ? "This machine differs from Git. Change it in Debian, or change machine.toml:"
            : 'Git has changes for this machine. "snakeden apply" makes them:',
          ...changes.flatMap(({ title, details = [], warning }) => [
            `  ${title}`,
            ...details.map((line) => `    ${line}`),
            ...(warning ? [`    Careful: ${warning}`] : []),
          ]),
        ];
  const before = failed?.changes.map(
    ({ title, problem }) =>
      `Failed ${timeWords(failed.at)}: ${title}. ${problem}`,
  );
  return [
    ...(trial ? [describeTrial(trial)] : []),
    ...[...lines, ...problems, ...(before ?? [])],
  ].join("\n");
}

const describeTrial = ({ titles, until }: NonNullable<OwnState["trial"]>) =>
  [
    `Undone ${timeWords(until)}, unless you keep it:`,
    ...titles.map((title) => `  ${title}`),
    'Sign in over SSH in a new window. When that works, run "snakeden keep".',
  ].join("\n");

export function describeUps(ups: NonNullable<OwnState["ups"]>): string {
  const { name = "UPS", power, since, charge, runtimeSeconds, problem } = ups;
  if (problem) return problem;
  const facts = [
    power === "battery"
      ? `runs on battery${since ? `, power went off ${timeWords(since)}` : ""}`
      : power === "outlet"
        ? "has power"
        : "doesn't say how it is",
    ...(charge !== undefined ? [`${charge} % charged`] : []),
    ...(runtimeSeconds !== undefined
      ? [`lasts ${Math.round(runtimeSeconds / 60)} minutes`]
      : []),
    ...(ups.needsNewBattery ? ["needs a new battery"] : []),
  ];
  return `${name}: ${facts.join(", ")}`;
}

/** Makes the machine what Git says. It shows everything before it begins. */
export async function applyMachine(options: Options): Promise<number> {
  const { terminal, json } = options;
  const machine = await lookAtMachine(options);
  const { look, problem } = machine;
  if (!look) {
    throw new AgentProblem(problem ?? "The machine is still being looked at.");
  }
  if (look.changes.length === 0) {
    const says = describeLook(machine);
    if (json) terminal.out(JSON.stringify({ status: "succeeded", note: says }));
    else terminal.out(says);
    return 0;
  }
  if (look.isOnlyShown) {
    throw new AgentProblem(
      `${describeLook(machine)}\nSnakeDen can't make these changes on this machine.`,
    );
  }
  if (!json) terminal.error(describeLook(machine));
  return await carryOut(
    options,
    { kind: "apply-machine", seen: look.id },
    "This machine is as Git has it now.",
  );
}

/** Keeps changes that would be undone otherwise, because they could have locked somebody out. */
export async function keepMachine(options: Options): Promise<number> {
  const { trial } = (await options.client.requireState()).machine;
  if (!trial) throw new AgentProblem("No changes are waiting to be kept.");
  return await carryOut(
    options,
    { kind: "keep-machine" },
    "The changes stay now.",
  );
}

const stateWords: Record<OwnState["vms"][number]["state"], string> = {
  running: "Running",
  stopped: "Stopped",
  missing: "Missing",
  failed: "Failed",
  unknown: "Unknown",
};

export async function showVms({
  client,
  terminal,
  json,
}: Options): Promise<number> {
  const { vms } = (await client.requireState()).machine;
  if (json) terminal.out(JSON.stringify(vms));
  else if (vms.length === 0) terminal.out("This machine has no VMs.");
  else {
    const rows = vms.map(({ name, state, cpus, memory, autostart }) => [
      ...[name, stateWords[state], String(cpus)],
      memory % 1024 === 0 ? `${memory / 1024} GiB` : `${memory} MiB`,
      autostart ? "Starts with the machine" : "",
    ]);
    terminal.out(table([["VM", "STATE", "THREADS", "MEMORY", ""], ...rows]));
    const problems = new Set(vms.flatMap(({ problem }) => problem ?? []));
    if (problems.size > 0) terminal.out(`\n${[...problems].join("\n")}`);
  }
  return 0;
}

export async function changeVm(
  options: Options,
  action: "start" | "stop" | "restart",
  vm: string,
): Promise<number> {
  const { vms } = (await options.client.requireState()).machine;
  if (!vms.some(({ name }) => name === vm)) {
    throw new AgentProblem(
      `This machine has no VM called ${vm}. "snakeden vms" lists them.`,
    );
  }
  const done = {
    start: `${vm} runs.`,
    stop: `${vm} is shut down.`,
    restart: `${vm} runs again.`,
  };
  return await carryOut(
    options,
    { kind: "control-vm", vm, action },
    done[action],
  );
}
