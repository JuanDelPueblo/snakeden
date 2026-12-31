import { setTimeout as sleep } from "node:timers/promises";
import { Newest } from "../newest.ts";
import {
  exportClients,
  type Machine,
  readMachine,
  writersOf,
} from "../../config/machine.ts";
import { shorten } from "../store.ts";
import { Queue } from "../apps/queue.ts";
import { type Run, run as runProgram } from "../run.ts";
import type { Step } from "../system.ts";
import { lookAtAccounts } from "./accounts.ts";
import { brokenFolders, missingFolder, readDatasets } from "./datasets.ts";
import { lookAtExports } from "./exports.ts";
import type { DebianMachine } from "./debian-change.ts";
import { lookAtDebianNetwork } from "./debian-network.ts";
import { lookAtParts } from "./debian-parts.ts";
import { debianLooks } from "./debian.ts";
import type { DebianChanger } from "./debian-types.ts";
import { debianPaths, type Paths, systemPaths } from "./files.ts";
import { Memory } from "./memory.ts";
import {
  lookAtNetwork,
  type NetworkOptions,
  networkTitle,
  recoverNetwork,
} from "./network.ts";
import { keepNews, rememberedNews } from "./news.ts";
import {
  type Differences,
  exactly,
  lookAtTopics,
  requireMachine,
  strangeToDebian,
  toChange,
} from "./plan.ts";
import { lookAtPools, startScrubs, unlockAll } from "./pools.ts";
import { lookAtPorts } from "./ports.ts";
import { lookAtShares } from "./shares.ts";
import { lookAtSnapshots, snapshotStates, takeSnapshots } from "./snapshots.ts";
import {
  debianTopics,
  type Findings,
  type MachineLook,
  MachineProblem,
  type MachineResult,
  type MachineSettings,
  type MachineState,
  type News,
  type Planned,
  imageTopics,
  type Topic,
  type UpsState,
} from "./types.ts";
import { lookAtUps, readUps } from "./ups.ts";
import { contentId } from "../../core/content-id.ts";
import { lookAtFolders } from "./folders.ts";
import { findPlaces } from "./places.ts";
import { deleteState, saveState } from "./vm-states.ts";
import type { DiskTools } from "./vm-disks.ts";
import {
  controlVm,
  deleteVm,
  openConsole,
  undoVm,
  diskFolders,
  lookAtVms,
  readVms,
  startLater,
  startWaiting,
} from "./vms.ts";

type ImageTopic = (typeof imageTopics)[number];
type DebianTopic = (typeof debianTopics)[number];
const topicsOnDebian = [...debianTopics, ...imageTopics] as const;
const isDebianTopic = (topic: Topic): topic is DebianTopic =>
  debianTopics.some((one) => one === topic);
/** These changes go back unless somebody keeps them. */
const isOnTrial = (topic: Topic) =>
  ["ssh", "firewall", "network"].includes(topic);
const nothing: Findings = { changes: [], problems: [] };

/** How many rounds lie between two looks at everything. */
const roundsToRepair = 5;
const scrubPauseMs = 60 * 60_000;
const givenUpMs = 60 * 60_000;
/** How long the state of the machine waits for a repair or a snapshot. */
const longestSilenceMs = 10_000;

export type MachineSettingsOptions = NetworkOptions & {
  /** machine.toml as it is in Git now, and what secrets.env next to it holds. */
  readConfig: () => Promise<{ toml: string; secrets: Record<string, string> }>;
  run?: Run;
  paths?: Partial<Paths>;
  now?: () => Date;
  /** Only for tests, which can't download a whole system. */
  getImage?: DiskTools["getImage"];
  /** How often `watch` looks at everything. */
  roundMs?: number;
  /** Set on a machine with its own Debian. */
  debian?: DebianTools;
  /**
   * For everybody who changes the files of the firewall. systemd takes a second wish to read them again
   * for the first one while that is still being carried out, and would miss a file that came in between.
   */
  firewallChanges?: Queue;
};

/**
 * What a machine has whose system is its own Debian. SnakeDen only looks after what machine.toml names
 * there. What somebody changes manually in packages, updates, SSH, the firewall and the network is shown and
 * stays, until a person applies machine.toml.
 */
export type DebianTools = {
  /** Makes the changes. Without one, they are only shown. */
  changer?: DebianChanger & Partial<Pick<DebianMachine, "apt" | "pending">>;
  /** Where the homes of the accounts are. */
  root?: string;
};

/** Everything that differs, with how to change it. */
type Plan = Differences<Topic, Planned> & {
  toml: string;
};

export function createMachineSettings(
  options: MachineSettingsOptions,
): MachineSettings {
  const { readConfig, run = runProgram, now = () => new Date() } = options;
  const { roundMs = 60_000, firewallChanges = new Queue(), debian } = options;
  const paths: Paths = {
    ...systemPaths,
    ...(debian && debianPaths),
    ...options.paths,
  };
  const topicsHere = debian ? topicsOnDebian : imageTopics;
  const memory = new Memory(paths.data);
  const changes = new Queue();
  /** Undefined until the first look after the start. */
  let latest: News[] | undefined;
  const news = () => (latest ??= rememberedNews(memory));
  let onBatterySince: string | undefined;
  /** What `repair` couldn't do. It's tried again when something else differs, or after a while. */
  /** The images of new VMs that were downloaded for the change that comes now. */
  const prepared = new Map<string, Promise<string>>();
  let given: { what: string; at: number } | undefined;
  let scrubsLookedAt = -Infinity;

  function requireChanger(): void {
    if (debian?.changer) return;
    throw new MachineProblem(
      "SnakeDen only shows what differs on this machine. Change it in Debian.",
    );
  }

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
    const machine = requireMachine(toml);
    const agreed = agreedMachine();
    const storage = readStorage(machine);
    /** For the shares, a folder that is made before them counts as there. */
    const withNewFolders = async () => {
      const { datasets, broken } = await storage;
      const rest = [...broken].filter(
        ([path, problem]) => !isThorough || problem !== missingFolder(path),
      );
      return { datasets, broken: new Map(rest) };
    };
    // Each topic that needs it says so when it fails, and the others go on.
    storage.catch(() => {});
    const looks: Record<ImageTopic, () => Findings | Promise<Findings>> = {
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
      folders: async () => {
        const { broken } = await storage;
        return lookAtFolders(machine, broken, run, paths);
      },
      shares: async () => {
        const { datasets, broken } = await withNewFolders();
        const where = [datasets, broken, run, memory, paths] as const;
        return await lookAtShares(machine, secrets, ...where);
      },
      exports: async () => {
        const { datasets, broken } = await withNewFolders();
        return await lookAtExports(
          ...([machine, datasets, broken, run, memory, paths] as const),
        );
      },
      ports: () => lookAtPorts(machine, run, memory, paths, firewallChanges),
      ups: () => lookAtUps(machine, run, memory, paths),
      network: () => lookAtNetwork(machine, run, memory, paths, options),
      vms: async () => {
        const { datasets, broken } = await storage;
        const { getImage } = options;
        const tools = { run, paths, getImage, prepared };
        return await lookAtVms(machine, datasets, broken, tools, memory);
      },
    };
    if (!debian) return { toml, ...(await lookAtTopics(imageTopics, looks)) };

    const { changer, root = "/" } = debian;
    const looksHere = debianLooks(machine, { run, paths, root, changer });
    const { apt, pending: trial } = changer ?? {};
    const parts = lookAtParts(machine, { run, paths, apt });
    parts.catch(() => {});
    const tools = { run, paths, memory, options, apt, trial };
    const all = Object.fromEntries(
      topicsHere.map((topic) => [
        topic,
        async (): Promise<Findings> => {
          if (isDebianTopic(topic)) {
            // Nobody repairs these, so only a person wants to know.
            return isThorough ? await looksHere[topic]() : nothing;
          }
          // The firewall has the ports there.
          if (topic === "ports") return nothing;
          if (topic === "network") {
            return isThorough
              ? await lookAtDebianNetwork(machine, tools)
              : nothing;
          }
          const { found, waiting } = await parts;
          const own = found.get(topic) ?? nothing;
          if (waiting.has(topic)) return own;
          const { changes, problems } = await looks[topic]();
          return {
            changes: [...own.changes, ...changes],
            problems: [...own.problems, ...problems],
          };
        },
      ]),
    ) as Record<Topic, () => Promise<Findings>>;
    return { toml, ...(await lookAtTopics(topicsHere, all)) };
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
            : "Something unexpected went wrong. The log of the machine has the details.";
        result.failed.push({ topic, title: planned.title, problem });
      }
    }
    return result;
  }

  /**
   * What differs from the agreement and can be made without a person. Git may have something else by now,
   * for example because somebody has taken a change back that went wrong. So only what both want counts.
   */
  async function findRepairs(): Promise<Plan["steps"]> {
    const agreed = memory.agreed();
    const git = await readConfig().catch((error: unknown) => {
      const isKnown = error instanceof MachineProblem;
      console.error(
        "Couldn't read machine.toml:",
        isKnown ? error.message : error,
      );
      return undefined;
    });
    let inGit: Set<string> | undefined;
    if (git && git.toml !== agreed) {
      const wanted = await plan(git.toml, git.secrets, false).catch(
        (error: unknown) => {
          // A mistake in Git takes nothing away from the agreement.
          if (error instanceof MachineProblem) return undefined;
          throw error;
        },
      );
      if (wanted?.steps.length === 0 && wanted.problems.length === 0) {
        // The machine is like that already, so there is nothing that somebody could agree to.
        memory.agree(git.toml);
        return [];
      }
      inGit = wanted && new Set(wanted.steps.map(exactly));
    }
    if (agreed === undefined) return [];
    // What needs a secret also needs a person, so none is given here.
    const { steps } = await plan(agreed, {}, false);
    return steps.filter(
      (one) => !one.planned.needsPerson && (!inGit || inGit.has(exactly(one))),
    );
  }

  /**
   * Makes the changes of a Debian in an order that suits a person. Installing programs can take many minutes,
   * and what only shows afterwards belongs to the same agreement, such as the shares after Samba. What goes
   * back unless somebody keeps it comes after that, or its time would be over before anybody can. VMs need
   * the new network, so they are last.
   */
  async function makeInStages(
    steps: Plan["steps"],
    toml: string,
    secrets: Record<string, string>,
    step: Step,
  ): Promise<MachineResult> {
    const result: MachineResult = { done: [], failed: [] };
    const agreed = new Set(steps.map(exactly));
    const tried = new Set<string>();
    const opensMore = steps.some(({ planned }) => planned.opens);
    const stageOf = ({ topic, planned }: Plan["steps"][number]) => {
      // With a warning, it stops everything on the machine for a moment, and this program with it.
      if (topic === "updates") return planned.warning ? 5 : 0;
      if (planned.opens) return 1;
      return topic === "vms" ? 4 : isOnTrial(topic) ? 3 : 2;
    };
    let left = steps;
    for (let pass = 0; left.length > 0 && pass < 10; pass++) {
      const stage = Math.min(...left.map(stageOf));
      const next = left.filter((one) => stageOf(one) === stage);
      // Those of the first look were prepared before anything else had to wait.
      if (pass > 0) {
        for (const { planned } of next) await planned.prepare?.(step);
      }
      const { done, failed } =
        stage === 5 && debian?.changer?.trial()
          ? { done: [], failed: next.map(waitsForKeep) }
          : await make(next, step);
      result.done.push(...done);
      result.failed.push(...failed);
      next.forEach((one) => tried.add(exactly(one)));
      left = (await plan(toml, secrets)).steps.filter(
        (one) =>
          (opensMore || agreed.has(exactly(one))) &&
          // One that is still there after its turn has failed, or didn't help.
          !tried.has(exactly(one)) &&
          !result.failed.some(({ topic }) => topic === one.topic),
      );
    }
    return result;
  }

  /** It can take longer than the time in which somebody has to keep the others. */
  const waitsForKeep = ({ topic, planned }: Plan["steps"][number]) => ({
    ...{ topic, title: planned.title },
    problem:
      'Other changes have to be kept first. Run "snakeden keep" on the machine, and then apply this one.',
  });

  async function repair(step: Step): Promise<MachineResult> {
    const result: MachineResult = { done: [], failed: [] };
    for (const { name, problem } of await startWaiting(memory, paths)) {
      const title = `Start the VM ${name}`;
      result.failed.push({ topic: "vms", title, problem });
    }
    // One repair can make room for another, such as a mounted dataset for the share on it.
    for (let pass = 0; pass < 3; pass++) {
      const steps = await findRepairs();
      const what = steps.map(exactly).join();
      const time = now().getTime();
      if (steps.length === 0) break;
      if (given?.what === what && Math.abs(time - given.at) < givenUpMs) break;
      const { done, failed } = await make(steps, step);
      result.done.push(...done);
      result.failed.push(...failed);
      given = failed.length > 0 ? { what, at: time } : undefined;
      if (failed.length > 0) break;
    }
    return result;
  }

  async function tend(): Promise<void> {
    // One that shut down too late waits for this.
    await startWaiting(memory, paths);
    const machine = agreedMachine();
    if (machine) {
      await takeSnapshots(machine.snapshots, run, memory, now);
      const time = now().getTime();
      const passed = Math.abs(time - scrubsLookedAt);
      if (machine.pools.length > 0 && passed >= scrubPauseMs) {
        scrubsLookedAt = time;
        await startScrubs(machine, run, memory, now());
      }
    }
    // Without pools, the log of another system is no business of SnakeDen.
    if (debian && !machine?.pools.length) return;
    latest = await keepNews(run, memory, now()).catch((error: unknown) => {
      console.error("Couldn't read the journal:", error);
      return latest;
    });
  }

  async function readUpsState(): Promise<UpsState> {
    const ups = await readUps(run);
    if (ups.power === "outlet") onBatterySince = undefined;
    if (ups.power === "battery") onBatterySince ??= now().toISOString();
    return { ...ups, ...(onBatterySince && { since: onBatterySince }) };
  }

  const states = new Newest<MachineState>();
  /** Several can ask at once, and nobody may go back to how it was before what another one has heard. */
  async function state(): Promise<MachineState> {
    const keep = states.begin();
    keep(await readState());
    return states.value!;
  }
  async function readState(): Promise<MachineState> {
    const machine = agreedMachine();
    const pending = debian?.changer?.trial();
    const trial = pending ? { trial: pending } : {};
    if (!machine) return { ...emptyState, news: news(), ...trial };
    const [storage, ups, vms] = await Promise.all([
      readStorage(machine).catch((error: unknown) => {
        if (!(error instanceof MachineProblem)) throw error;
        return error.message;
      }),
      machine.ups && readUpsState(),
      readVms(machine.vms, run, memory, paths, machine.network?.bridge),
    ]);
    const withProblem = (path: string) => {
      const problem =
        typeof storage === "string" ? storage : storage.broken.get(path);
      return problem ? { problem } : {};
    };
    const isOpen = (pool: string) =>
      typeof storage === "string" ||
      storage.datasets.some(({ name }) => name === pool);
    return {
      missingPools: machine.pools.filter((pool) => !isOpen(pool)),
      shares: machine.shares.map((share) => {
        const { name, path, users } = share;
        const writers = writersOf(share);
        return {
          ...{ name, path, users, writers },
          isWritable: users.length > 0 && writers.length === users.length,
          ...withProblem(path),
        };
      }),
      exports: machine.exports.map((one) => {
        const { path, user, isReadOnly } = one;
        const clients = exportClients(one);
        return {
          ...{ path, clients, client: shorten(clients.join(", "), 100) },
          ...{ user, ...(isReadOnly && { isReadOnly }) },
          ...withProblem(path),
        };
      }),
      snapshots: snapshotStates(
        machine.snapshots,
        typeof storage === "string" ? undefined : storage.datasets,
        memory,
        now(),
      ),
      ...(ups && { ups }),
      vms,
      news: news(),
      ...trial,
    };
  }

  /** Until the next round, or until a change begins to wait for a person or doesn't any more. */
  async function pause(signal: AbortSignal): Promise<void> {
    const trial = () => debian?.changer?.trial()?.until;
    const before = trial();
    const end = performance.now() + roundMs;
    while (!signal.aborted && performance.now() < end) {
      const rest = Math.min(end - performance.now(), longestSilenceMs);
      await sleep(rest, undefined, { signal }).catch(() => {});
      if (trial() !== before) return;
    }
  }

  const quiet: Step = () => {};
  /** The volume of a VM that somebody has agreed to. */
  function diskOf(name: string): string {
    const vm = agreedMachine()?.vms.find((one) => one.name === name);
    if (!vm) throw new MachineProblem(`This machine has no VM named ${name}.`);
    if (vm.disk.startsWith("/")) {
      throw new MachineProblem(
        `The disk of ${name} is a file, so there are no snapshots.`,
      );
    }
    return vm.disk;
  }
  return {
    async look(): Promise<MachineLook> {
      const { toml, secrets } = await readConfig();
      const { id, steps, problems } = await plan(toml, secrets);
      const file = contentId(toml);
      if (steps.length === 0 && problems.length === 0) {
        // The machine is like that already, so there is nothing that somebody could agree to.
        if (memory.agreed() !== toml) memory.agree(toml);
      }
      return {
        ...{ id, file, changes: steps.map(toChange) },
        problems: debian ? problems : [...problems, ...strangeToDebian(toml)],
        ...(debian && !debian.changer && { isOnlyShown: true as const }),
      };
    },

    apply: async (seen, step = quiet) => {
      if (debian) requireChanger();
      const other = () =>
        new MachineProblem(
          "Something else differs now. Look at the changes again.",
        );
      const wanted = await changes.run(async () => {
        const { toml, secrets } = await readConfig();
        return await plan(toml, secrets);
      });
      if (wanted.id !== seen) throw other();
      const agreed = new Set(wanted.steps.map(exactly));
      try {
        for (const { planned } of wanted.steps) await planned.prepare?.(step);
        return await changes.run(() => carryOut(wanted.toml, agreed));
      } finally {
        prepared.clear();
      }

      async function carryOut(agreedToml: string, agreed: Set<string>) {
        const { toml, secrets } = await readConfig();
        const { steps } = await plan(toml, secrets);
        // Something may have been repaired meanwhile, but nobody has agreed to anything more.
        const isMore = steps.some((one) => !agreed.has(exactly(one)));
        if (toml !== agreedToml || isMore) throw other();
        // First, so that a kill in between leaves something that can go on.
        memory.agree(toml);
        given = undefined;
        const result = debian
          ? await makeInStages(steps, toml, secrets, step)
          : await make(steps, step);
        if (result.failed.length > 0) return result;
        // For example the share on a dataset that was just unlocked.
        const { done, failed } = await repair(step);
        return { done: [...result.done, ...done], failed };
      }
    },

    recover: (step = quiet) =>
      changes.run(async () => {
        const network = await recoverNetwork(run, memory, paths, options);
        const machine = agreedMachine();
        const failed: MachineResult["failed"] = [];
        if (network === "back") {
          const problem =
            "The change was interrupted before the new settings had proven to work, so the old ones are back.";
          failed.push({ topic: "network", title: networkTitle, problem });
        }
        let opened: string[] = [];
        if (machine && machine.pools.length > 0) {
          try {
            const datasets = await readDatasets(run);
            const result = await unlockAll(machine, datasets, run, paths);
            opened = result.opened;
            for (const { name, problem } of result.failed) {
              const title = `Unlock the folder ${name}`;
              failed.push({ topic: "pools", title, problem });
            }
          } catch (error) {
            if (!(error instanceof MachineProblem)) throw error;
            const problem = error.message;
            failed.push({ topic: "pools", title: "Unlock folders", problem });
          }
        }
        startLater(machine?.vms ?? [], opened, memory);
        const result = await repair(step);
        return {
          done: [
            ...(network === "kept" ? [networkTitle] : []),
            ...opened.map((name) => `Unlock the folder ${name}`),
            ...result.done,
          ],
          failed: [...failed, ...result.failed],
        };
      }),

    repair: (step = quiet) => changes.run(() => repair(step)),
    tend: () => changes.run(tend),
    async keep() {
      if (debian) requireChanger();
      const changer = debian?.changer;
      if (!changer?.trial()) {
        throw new MachineProblem(
          "No changes are waiting to be kept. Look at the changes again.",
        );
      }
      await changer.keep();
    },
    state,

    async watch(tell, signal) {
      let rounds = 0;
      let work: Promise<void> | undefined;
      const care = async () => {
        if (rounds++ % roundsToRepair === 0) {
          await changes.run(() => repair(quiet));
        }
        await changes.run(tend);
      };
      while (!signal.aborted) {
        work ??= care()
          .catch((error) =>
            console.error("Couldn't look after the machine:", error),
          )
          .finally(() => (work = undefined));
        // Something else can keep it waiting for long. The state is news also then, for example a UPS that
        // runs on its battery.
        const waiting = new AbortController();
        const patience = sleep(
          Math.min(roundMs, longestSilenceMs),
          ...([undefined, waiting] as const),
        );
        await Promise.race([work, patience.catch(() => {})]);
        waiting.abort();
        try {
          const found = await state();
          if (!signal.aborted) tell(found);
        } catch (error) {
          console.error("Couldn't look after the machine:", error);
        }
        await pause(signal);
      }
    },

    controlVm: (name, action, step = quiet) =>
      changes.run(() => controlVm(name, action, step, memory, paths)),
    findPlaces: () => findPlaces(run, paths),
    openConsole: (name, size) => openConsole(name, size, paths),
    saveVm: (name) =>
      changes.run(async () => {
        const disk = diskOf(name);
        await saveState(name, disk, "person", run, now());
      }),
    undoVm: async (name, state, step = quiet) =>
      undoVm(
        ...([{ name, disk: diskOf(name) }, state, step] as const),
        ...([run, memory, paths, now()] as const),
        (work) => changes.run(work),
      ),
    deleteVmState: (name, state) =>
      changes.run(() => deleteState(name, diskOf(name), state, run)),
    deleteVm: (name, disk) =>
      changes.run(async () => {
        const agreed = agreedMachine()?.vms ?? [];
        const { toml } = await readConfig();
        const inGit = readMachine(toml, () => {}).vms;
        // Whatever somebody has agreed to counts too, until the machine is as Git says.
        const others = agreed.filter((vm) => vm.name !== name);
        const vms = [...inGit, ...others];
        await deleteVm(name, disk, vms, run, memory, paths);
      }),
  };
}

const emptyState: MachineState = {
  ...{
    missingPools: [],
    shares: [],
    exports: [],
    snapshots: [],
    vms: [],
    news: [],
  },
};
