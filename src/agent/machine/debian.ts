import { setTimeout as sleep } from "node:timers/promises";
import type { Machine } from "../../config/machine.ts";
import { contentId } from "../../core/content-id.ts";
import { Queue } from "../apps/queue.ts";
import { type Run, run as runProgram } from "../run.ts";
import {
  lookAtFirewall,
  lookAtPackages,
  lookAtUpdates,
} from "./debian-look.ts";
import { lookAtSsh, type SshPaths } from "./debian-look-ssh.ts";
import type { DebianChanger, DebianWant } from "./debian-types.ts";
import { lookAtTopics, requireMachine, toChange } from "./plan.ts";
import {
  debianTopics,
  MachineProblem,
  type MachineResult,
  type MachineSettings,
  type MachineState,
} from "./types.ts";

const usualPaths: SshPaths = { etc: "/etc", root: "/" };
const nothing = { done: [], failed: [] };

export type DebianSettingsOptions = {
  /** machine.toml as it is in Git now. */
  readConfig: () => Promise<{ toml: string }>;
  run?: Run;
  /** Makes the changes. Without one, they are only shown. */
  changer?: DebianChanger;
  paths?: Partial<SshPaths>;
  /** How often `watch` tells how it is. */
  roundMs?: number;
};

/**
 * For a machine with its own Debian. SnakeDen only looks after what machine.toml names, and everything else
 * is Debian's. What somebody changes there by hand is shown and stays, until a person applies machine.toml.
 */
export function debianSettings(
  options: DebianSettingsOptions,
): MachineSettings {
  const { readConfig, run = runProgram, changer, roundMs = 10_000 } = options;
  const paths = { ...usualPaths, ...options.paths };
  const changes = new Queue();

  async function plan() {
    const { toml } = await readConfig();
    const want = wantOf(requireMachine(toml));
    const found = await lookAtTopics(debianTopics, {
      packages: () => lookAtPackages(want, run),
      updates: () => lookAtUpdates(want, run, paths, changer !== undefined),
      ssh: () => lookAtSsh(want, run, paths, changer !== undefined),
      firewall: () => lookAtFirewall(want, run, paths, changer),
    });
    return { toml, want, ...found };
  }

  const refuse = async (): Promise<never> => {
    throw new MachineProblem(
      "SnakeDen doesn't look after this on a machine with Debian.",
    );
  };
  const requireChanger = () => {
    if (changer) return changer;
    throw new MachineProblem(
      "SnakeDen only shows what differs on this machine. Change it in Debian.",
    );
  };
  const state = async (): Promise<MachineState> => {
    const trial = changer?.trial();
    return {
      ...{ missingPools: [], shares: [], exports: [], snapshots: [] },
      ...{ vms: [], news: [], ...(trial && { trial }) },
    };
  };

  return {
    async look() {
      const { id, toml, steps, problems } = await plan();
      return {
        ...{ id, file: contentId(toml), changes: steps.map(toChange) },
        problems,
        ...(!changer && { isOnlyShown: true }),
      };
    },

    async apply(seen, step = () => {}) {
      const maker = requireChanger();
      return await changes.run(async () => {
        const { id, want, steps } = await plan();
        if (id !== seen) {
          throw new MachineProblem(
            "Something else differs now. Look at the changes again.",
          );
        }
        const result: MachineResult = { done: [], failed: [] };
        for (const topic of debianTopics) {
          const titles = steps
            .filter((one) => one.topic === topic)
            .map(({ planned }) => planned.title);
          if (titles.length === 0) continue;
          step(titles[0]!);
          try {
            await maker.change(topic, want, titles, step);
            result.done.push(...titles);
          } catch (error) {
            const isKnown = error instanceof MachineProblem;
            if (!isKnown) console.error(`Couldn't change the ${topic}:`, error);
            const problem = isKnown
              ? error.message
              : "Something unexpected went wrong. The log of the machine has the details.";
            result.failed.push(
              ...titles.map((title) => ({ topic, title, problem })),
            );
          }
        }
        return result;
      });
    },

    async keep() {
      const changer = requireChanger();
      if (!changer.trial()) {
        throw new MachineProblem(
          "No changes are waiting to be kept. Look at the changes again.",
        );
      }
      await changer.keep();
    },

    // Nobody undoes here what a person has changed.
    recover: async () => nothing,
    repair: async () => nothing,
    tend: async () => {},
    state,

    async watch(tell, signal) {
      while (!signal.aborted) {
        tell(await state());
        // Without a changer, nothing here ever changes.
        if (!changer) return;
        await sleep(roundMs, undefined, { signal }).catch(() => {});
      }
    },

    controlVm: refuse,
    saveVm: refuse,
    undoVm: refuse,
    deleteVmState: refuse,
    deleteVm: refuse,
    findPlaces: refuse,
    openConsole: refuse,
  };
}

const wantOf = ({
  packages,
  updates,
  ssh,
  firewall,
  ports,
}: Machine): DebianWant => ({ packages, updates, ssh, firewall, ports });
