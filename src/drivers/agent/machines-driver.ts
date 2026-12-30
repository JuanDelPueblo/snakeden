import { randomUUID } from "node:crypto";
import { secretsFile } from "../../config/app.ts";
import { machineFormat } from "../../config/machine.ts";
import { contentId } from "../../core/content-id.ts";
import {
  gitFile,
  type MachinesDriver,
  Problem,
  type Progress,
  type VmsDriver,
} from "../../core/drivers.ts";
import { Queue } from "../../agent/apps/queue.ts";
import type { Request } from "../../agent/protocol.ts";
import { requireSingle } from "./alerts.ts";
import type { Place } from "./apps.ts";
import type { Link } from "./link.ts";
import { vmIdOf } from "./own.ts";
import type { Pace } from "./pace.ts";

const inGit = ({ machine, repo }: Place, path: string) => {
  if (!repo)
    throw new Problem(
      "Set GITHUB_REPO and GITHUB_TOKEN for SnakeDen first.",
      409,
    );
  return gitFile(repo, "main", `${machine.id}/${path}`);
};
export const machineFile = (place: Place) => inGit(place, "machine.toml");

/** Sends a request and shows its steps, each only once. */
async function follow(
  link: Link,
  pace: Pace,
  request: Request,
  progress: Progress,
  options: { late: string; first?: string; stepOf?: (title: string) => string },
  isPart?: boolean,
): Promise<void> {
  const { late, first, stepOf = (title) => title } = options;
  let last = first;
  if (first) progress.step(first);
  const id = randomUUID();
  // The next den finds the result under this id, whatever happens to this one.
  progress.continues?.(id, isPart);
  await link.request(
    request,
    {
      onStep(title) {
        const step = stepOf(title);
        if (step === last) return;
        last = step;
        progress.step(step);
      },
      limitMs: pace.changeMs,
      late,
      awayMs: pace.awayMs,
    },
    id,
  ).done;
}

/** Makes the machine what its machine.toml says, one step for each change. */
export async function applyToMachine(
  link: Link,
  pace: Pace,
  seen: string,
  progress: Progress,
  /** Whether something else follows, such as changes of apps. */
  isPart: boolean,
): Promise<void> {
  requireSingle(link);
  const late = `${link.name} still hasn't finished. Check the machine.`;
  const request = { kind: "apply-machine" as const, seen };
  await follow(link, pace, request, progress, { late }, isPart);
}

/** What the den does with the VMs of one machine. */
export const agentVms = (
  link: Link,
  pace: Pace,
): Pick<VmsDriver, "changeVm"> => ({
  async changeVm(vmId, action, progress) {
    requireSingle(link);
    const vm = findVm(link, vmId);
    await follow(
      ...([link, pace, { kind: "control-vm", vm, action }, progress] as const),
      {
        first: action === "start" ? "Starting" : "Shutting down",
        // The page names the VM already.
        stepOf: (title) => title.replace(` ${vm}`, ""),
        late: `${link.name} still hasn't finished. Check the VM.`,
      },
    );
  },
});

/** Its name, as the machine knows it. */
function findVm({ own, id }: Link, vmId: string): string {
  const vm = own?.vms.find(({ name }) => vmId === vmIdOf(id, { name }));
  if (!vm) throw new Problem("This VM doesn't exist anymore.", 404);
  return vm.name;
}

/** Changes the settings of one machine, through Git and its agent. */
export function agentMachine(
  link: Link,
  place: Place,
  pace: Pace,
): Omit<MachinesDriver, "id" | "name" | "run"> {
  const { name: machine } = link;
  const quick = (late: string) => ({
    limitMs: pace.quickMs,
    late,
    awayMs: pace.graceMs,
  });

  /** Afterwards, the machine has looked at what Git holds now. */
  async function askGit() {
    await link.request(
      { kind: "check-apps" },
      quick(`${machine} is still asking Git. Try again in a moment.`),
    ).done;
    const { own, apps } = link;
    if (!own || !apps?.commit) throw link.silent();
    if (own.problem) throw new Problem(own.problem, 409);
    if (!own.look) {
      throw new Problem(
        `${machine} is still looking at its settings. Try again in a moment.`,
        409,
      );
    }
    // An older one doesn't say which settings it has seen, or couldn't read them.
    if (!own.look.file || (own.look.format ?? 1) < machineFormat) {
      throw new Problem(
        `Update SnakeDen's program on ${machine} first, on the page of the machine.`,
        409,
      );
    }
    return { look: own.look, commit: apps.commit.id };
  }

  async function change(request: Request, progress: Progress): Promise<void> {
    requireSingle(link);
    const late = `${machine} still hasn't finished. Check the machine.`;
    await follow(link, pace, request, progress, { late });
  }

  /** Two people can change something else about the same machine. The second one waits. */
  const changes = new Queue();
  async function changeMachine(
    save: (seen: string) => Promise<string>,
    progress: Progress,
    isTakenBack?: true,
  ): Promise<void> {
    requireSingle(link);

    const before = await askGit();
    // On another system, what differs there has nothing to do with the settings that change here.
    const isApplied = !link.report?.host;
    if (isApplied && before.look.changes.length > 0 && !isTakenBack) {
      throw new Problem(
        `Other changes are waiting for ${machine}. Apply those first, under "Config changes".`,
        409,
      );
    }
    const file = contentId(await save(before.look.file!));
    progress.step(`Waiting until ${machine} has it`);
    const end = performance.now() + pace.arrivalMs;
    let now: typeof before;
    for (;;) {
      now = await askGit();
      // With only a new password, the file is the same as before.
      if (now.look.file === file && now.commit !== before.commit) break;
      if (performance.now() > end) {
        throw new Problem(
          `Git has the new settings, but ${machine} doesn't see them yet. Look under "Config changes" in a few minutes.`,
          504,
        );
      }
      await Bun.sleep(pace.askMs);
    }
    if (isApplied && now.look.changes.length > 0) {
      await applyToMachine(link, pace, now.look.id, progress, false);
    }
    const news = now.look.problems.filter(
      (one) => !before.look.problems.includes(one),
    );
    if (news.length > 0 && !isTakenBack) {
      throw new Problem(news.join(" "), 409);
    }
  }

  return {
    hasMachine: (id) => id === link.id,
    machineFile: () => machineFile(place),

    async findPlaces() {
      const { places } = await link.ask(
        { kind: "find-places" },
        "places",
        quick(`${machine} hasn't said what is on its pools. Try again.`),
      );
      return places;
    },

    async sealMachineSecrets(_, values) {
      const { commit } = await askGit();
      const { text, seen = "" } = await link.ask(
        { kind: "seal-secrets", commit, values },
        "sealed",
        quick(`${machine} hasn't encrypted the password. Try again.`),
      );
      return { file: inGit(place, secretsFile), seen, text };
    },

    changeMachine: (_, ...given) => changes.run(() => changeMachine(...given)),

    async saveVm(vmId, progress) {
      const vm = findVm(link, vmId);
      await change({ kind: "save-vm", vm }, progress);
    },
    async undoVm(vmId, state, progress) {
      const vm = findVm(link, vmId);
      await change({ kind: "undo-vm", vm, state }, progress);
    },
    async deleteVmState(vmId, state, progress) {
      const vm = findVm(link, vmId);
      await change({ kind: "delete-vm-state", vm, state }, progress);
    },

    async deleteVm(vmId, disk, progress) {
      // The machine doesn't name it anymore, so its id has to do.
      const vm = vmId.slice(link.id.length + 1);
      await change({ kind: "delete-vm", vm, ...(disk && { disk }) }, progress);
    },

    openConsole(vmId, size, reader) {
      requireSingle(link);
      return link.openConsole(findVm(link, vmId), size, reader);
    },
  };
}
