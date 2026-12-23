import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { type Machine, readMachine } from "../../config/machine.ts";
import {
  hasErrors,
  type Problem as Mistake,
  reportTo,
} from "../../config/problem.ts";
import { Queue } from "../apps/queue.ts";
import { type Run, run as runProgram } from "../run.ts";
import type { Step } from "../system.ts";
import { lookAtAccounts } from "./accounts.ts";
import { brokenFolders, readDatasets } from "./datasets.ts";
import { lookAtExports } from "./exports.ts";
import { type Paths, systemPaths } from "./files.ts";
import { Memory } from "./memory.ts";
import {
  lookAtNetwork,
  type NetworkOptions,
  recoverNetwork,
} from "./network.ts";
import { readNews } from "./news.ts";
import { lookAtPools, startScrubs, unlockAll } from "./pools.ts";
import { lookAtPorts } from "./ports.ts";
import { lookAtShares } from "./shares.ts";
import { lookAtSnapshots, snapshotStates, takeSnapshots } from "./snapshots.ts";
import {
  type Change,
  type Findings,
  type MachineLook,
  MachineProblem,
  type MachineResult,
  type MachineSettings,
  type MachineState,
  type News,
  type Planned,
  type Problem,
  type Topic,
  topics,
  type UpsState,
} from "./types.ts";
import { lookAtUps, readUps } from "./ups.ts";
import {
  controlVm,
  diskFolders,
  lookAtVms,
  readVms,
  recoverVms,
} from "./vms.ts";

const mostNews = 100;
const roundMs = 60_000;
/** How many rounds lie between two looks at everything. */
const roundsToRepair = 5;
const scrubPauseMs = 60 * 60_000;

export type MachineSettingsOptions = NetworkOptions & {
  /** machine.toml as it is in Git now, and what secrets.env next to it holds. */
  readConfig: () => Promise<{ toml: string; secrets: Record<string, string> }>;
  run?: Run;
  paths?: Partial<Paths>;
  now?: () => Date;
};

/** Everything that differs, with how to change it. */
type Plan = {
  id: string;
  toml: string;
  steps: { topic: Topic; planned: Planned }[];
  problems: Problem[];
};

export function createMachineSettings(
  options: MachineSettingsOptions,
): MachineSettings {
  const { readConfig, run = runProgram, now = () => new Date() } = options;
  const paths: Paths = { ...systemPaths, ...options.paths };
  const memory = new Memory(paths.data);
  const changes = new Queue();
  let news: News[] = [];
  let onBatterySince: string | undefined;
  /** What `repair` couldn't do. It isn't tried again until something else differs. */
  let given: string | undefined;
  let scrubsLookedAt = -Infinity;

  /** Undefined when nobody has agreed to anything yet. */
  function agreedMachine(): Machine | undefined {
    const toml = memory.agreed();
    return toml === undefined ? undefined : readMachine(toml, () => {});
  }

  /** The datasets, and what machine.toml names on them that can't be used now. */
  async function readStorage(machine: Machine) {
    const { pools, shares, exports, vms } = machine;
    const datasets = pools.length > 0 ? await readDatasets(run) : [];
    const folders = [
      ...[...shares, ...exports].map(({ path }) => path),
      ...diskFolders(vms),
    ];
    const broken = await brokenFolders(folders, datasets, run, paths);
    return { datasets, broken };
  }

  async function plan(
    toml: string,
    secrets: Record<string, string>,
    isThorough = true,
  ): Promise<Plan> {
    const mistakes: Mistake[] = [];
    const machine = readMachine(toml, reportTo(mistakes, "machine.toml"));
    if (hasErrors(mistakes)) {
      throw new MachineProblem(
        `machine.toml has a mistake, so nothing can change: ${mistakes[0]!.text}`,
      );
    }
    const agreed = agreedMachine();
    const storage = readStorage(machine);
    // Each topic that needs it says so when it fails, and the others go on.
    storage.catch(() => {});
    const looks: Record<Topic, () => Findings | Promise<Findings>> = {
      accounts: () => lookAtAccounts(machine, run),
      pools: async () => {
        const { datasets } = await storage;
        return await lookAtPools(machine, datasets, run, paths, isThorough);
      },
      snapshots: async () => {
        const { datasets } = await storage;
        const before = agreed?.snapshots ?? [];
        return lookAtSnapshots(machine.snapshots, before, datasets);
      },
      shares: async () => {
        const { datasets, broken } = await storage;
        const where = [datasets, broken, run, memory, paths] as const;
        return await lookAtShares(machine, secrets, ...where);
      },
      exports: async () => {
        const { datasets, broken } = await storage;
        return await lookAtExports(
          ...([machine, datasets, broken, run, memory, paths] as const),
        );
      },
      ports: () => lookAtPorts(machine, run, memory, paths),
      ups: () => lookAtUps(machine, run, memory, paths),
      network: () => lookAtNetwork(machine, run, memory, paths, options),
      vms: async () => {
        const { datasets, broken } = await storage;
        const where = [datasets, broken, run, memory, paths] as const;
        return await lookAtVms(machine, agreed?.vms ?? [], ...where);
      },
    };
    const found = await Promise.all(
      topics.map(async (topic) => {
        try {
          return { topic, ...(await looks[topic]()) };
        } catch (error) {
          if (!(error instanceof MachineProblem)) {
            console.error(`Couldn't look at the ${topic}:`, error);
          }
          const text =
            error instanceof MachineProblem
              ? error.message
              : `Couldn't find out what differs in the ${topic} of this machine.`;
          return { topic, changes: [], problems: [text] };
        }
      }),
    );
    const steps = found.flatMap(({ topic, changes }) =>
      changes.map((planned) => ({ topic, planned })),
    );
    const exact = steps.map(({ topic, planned: { make: _, ...rest } }) => ({
      topic,
      ...rest,
    }));
    return {
      id: createHash("sha256").update(JSON.stringify(exact)).digest("hex"),
      toml,
      steps,
      problems: found
        .flatMap(({ topic, problems }) =>
          problems.map((text) => ({ topic, text })),
        )
        // When ZFS doesn't answer, several topics say so.
        .filter(
          ({ text }, index, all) =>
            all.findIndex((one) => one.text === text) === index,
        ),
    };
  }

  async function make(
    steps: Plan["steps"],
    step: Step,
  ): Promise<MachineResult> {
    const result: MachineResult = { done: [], failed: [] };
    for (const { topic, planned } of steps) {
      step(planned.title);
      try {
        await planned.make(step);
        result.done.push(planned.title);
      } catch (error) {
        if (!(error instanceof MachineProblem)) {
          console.error(`Couldn't change the ${topic}:`, error);
        }
        const problem =
          error instanceof MachineProblem
            ? error.message
            : "It didn't work. The log of the agent says more.";
        result.failed.push({ topic, title: planned.title, problem });
      }
    }
    return result;
  }

  async function repair(step: Step): Promise<MachineResult> {
    const nothing: MachineResult = { done: [], failed: [] };
    const toml = memory.agreed();
    if (toml === undefined) return nothing;
    // What needs a secret also needs a person, so none is asked for here.
    const { id, steps } = await plan(toml, {}, false);
    const own = steps.filter(({ planned }) => !planned.needsPerson);
    if (own.length === 0 || id === given) return nothing;
    const result = await make(own, step);
    given = result.failed.length > 0 ? id : undefined;
    return result;
  }

  async function tend(): Promise<void> {
    const machine = agreedMachine();
    if (machine) {
      await takeSnapshots(machine.snapshots, run, memory, now);
      const time = now().getTime();
      if (machine.pools.length > 0 && time - scrubsLookedAt >= scrubPauseMs) {
        scrubsLookedAt = time;
        await startScrubs(machine, run, memory, now());
      }
    }
    const fresh = await readNews(run, memory).catch((error: unknown) => {
      console.error("Couldn't read the journal:", error);
      return [];
    });
    news = [...fresh, ...news].slice(0, mostNews);
  }

  async function readUpsState(): Promise<UpsState> {
    const ups = await readUps(run);
    if (ups.power === "outlet") onBatterySince = undefined;
    if (ups.power === "battery") onBatterySince ??= now().toISOString();
    return { ...ups, ...(onBatterySince && { since: onBatterySince }) };
  }

  async function state(): Promise<MachineState> {
    const machine = agreedMachine();
    if (!machine) return { ...emptyState, news };
    const [storage, ups, vms] = await Promise.all([
      readStorage(machine).catch((error: unknown) => {
        if (!(error instanceof MachineProblem)) throw error;
        return error.message;
      }),
      machine.ups && readUpsState(),
      readVms(machine.vms, paths),
    ]);
    const withProblem = (path: string) => {
      const problem =
        typeof storage === "string" ? storage : storage.broken.get(path);
      return problem ? { problem } : {};
    };
    return {
      shares: machine.shares.map(({ name, path }) => ({
        ...{ name, path },
        ...withProblem(path),
      })),
      exports: machine.exports.map(({ path, client }) => ({
        ...{ path, client },
        ...withProblem(path),
      })),
      snapshots: snapshotStates(
        machine.snapshots,
        typeof storage === "string" ? undefined : storage.datasets,
        memory,
        now(),
      ),
      ...(ups && { ups }),
      vms,
      news,
    };
  }

  const quiet: Step = () => {};
  return {
    async look(): Promise<MachineLook> {
      const { toml, secrets } = await readConfig();
      const { id, steps, problems } = await plan(toml, secrets);
      return { id, changes: steps.map(toChange), problems };
    },

    apply: (seen, step = quiet) =>
      changes.run(async () => {
        const { toml, secrets } = await readConfig();
        const { id, steps } = await plan(toml, secrets);
        if (id !== seen) {
          throw new MachineProblem(
            "Something else differs now. Look at the changes again.",
          );
        }
        // First, so that a kill in between leaves something that can go on.
        memory.agree(toml);
        given = undefined;
        return await make(steps, step);
      }),

    recover: (step = quiet) =>
      changes.run(async () => {
        await recoverNetwork(run, memory, paths);
        const machine = agreedMachine();
        const failed: MachineResult["failed"] = [];
        let opened: string[] = [];
        if (machine && machine.pools.length > 0) {
          try {
            const datasets = await readDatasets(run);
            const result = await unlockAll(machine, datasets, run, paths);
            opened = result.opened;
            for (const { name, problem } of result.failed) {
              const title = `Unlock the dataset ${name}`;
              failed.push({ topic: "pools", title, problem });
            }
          } catch (error) {
            if (!(error instanceof MachineProblem)) throw error;
            const problem = error.message;
            failed.push({ topic: "pools", title: "Unlock datasets", problem });
          }
        }
        const vms = await recoverVms(machine?.vms ?? [], opened, memory, paths);
        for (const { name, problem } of vms) {
          failed.push({ topic: "vms", title: `Start the VM ${name}`, problem });
        }
        const result = await repair(step);
        return {
          done: [
            ...opened.map((name) => `Unlock the dataset ${name}`),
            ...result.done,
          ],
          failed: [...failed, ...result.failed],
        };
      }),

    repair: (step = quiet) => changes.run(() => repair(step)),
    tend: () => changes.run(tend),
    state,

    async watch(tell, signal) {
      let told = "";
      for (let round = 0; !signal.aborted; round++) {
        try {
          await changes.run(tend);
          if (round % roundsToRepair === 0) {
            await changes.run(() => repair(quiet));
          }
          const found = await state();
          const text = JSON.stringify(found);
          if (text !== told && !signal.aborted) tell(found);
          told = text;
        } catch (error) {
          console.error("Couldn't look after the machine:", error);
        }
        await sleep(roundMs, undefined, { signal }).catch(() => {});
      }
    },

    controlVm: (name, action, step = quiet) =>
      changes.run(() => controlVm(name, action, step, memory, paths)),
  };
}

const emptyState: MachineState = {
  ...{ shares: [], exports: [], snapshots: [], vms: [], news: [] },
};

const toChange = ({ topic, planned }: Plan["steps"][number]): Change => {
  const { title, details, warning } = planned;
  return {
    topic,
    title,
    ...(details && { details }),
    ...(warning && { warning }),
  };
};
