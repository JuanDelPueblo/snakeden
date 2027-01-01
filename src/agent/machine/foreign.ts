import { contentId } from "../../core/content-id.ts";
import { strangeToDebian } from "./plan.ts";
import { type MachineSettings, MachineProblem } from "./types.ts";

const emptyLook = { id: "nothing", changes: [] };
const nothing = { done: [], failed: [] };

/**
 * For a machine whose system looks after itself, such as TrueNAS. Its machine.toml can describe disks,
 * shares, VMs and the network all the same, for the day when it gets Debian or SnakeDen's system. Until then,
 * nobody touches or misses them.
 */
export function foreignSettings(
  readConfig: () => Promise<{ toml: string }>,
): MachineSettings {
  const refuse = async (): Promise<never> => {
    throw new MachineProblem(
      "SnakeDen only runs the apps of this machine. Its own system looks after everything else.",
    );
  };
  const state = async () => ({
    ...{ missingPools: [], shares: [], exports: [], snapshots: [] },
    ...{ vms: [], news: [] },
  });
  return {
    async look() {
      const { toml } = await readConfig();
      const problems = strangeToDebian(toml);
      return { ...emptyLook, file: contentId(toml), problems };
    },
    recover: async () => nothing,
    repair: async () => nothing,
    tend: async () => {},
    state,
    // Nothing ever changes here.
    watch: async (tell) => tell(await state()),
    apply: refuse,
    keep: refuse,
    controlVm: refuse,
    saveVm: refuse,
    undoVm: refuse,
    deleteVmState: refuse,
    deleteVm: refuse,
    findPlaces: refuse,
    openConsole: refuse,
  };
}
