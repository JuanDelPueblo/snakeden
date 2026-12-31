import { join } from "node:path";
import { machineFormat } from "../config/machine.ts";
import { Newest } from "./newest.ts";
import type { MachineFiles } from "./machine-files.ts";
import {
  type MachineLook,
  MachineProblem,
  type MachineResult,
  type MachineSettings,
  type MachineState,
  type VmState,
} from "./machine/types.ts";
import { fitOwnState } from "./own-state.ts";
import type { OwnState, Request } from "./protocol.ts";
import { date, list, object, type Shape, text } from "./shape.ts";
import { readJson, shorten, writeSafely } from "./store.ts";
import { AgentProblem, type Step } from "./system.ts";

type OwnRequest = Extract<
  Request,
  {
    kind:
      | "apply-machine"
      | "control-vm"
      | "delete-vm"
      | "save-vm"
      | "undo-vm"
      | "delete-vm-state";
  }
>;

/** What the last change of the machine couldn't do. It's still true after a restart. */
const parseFailed = object({
  at: date,
  changes: list(object({ title: text(300), problem: text(1500) }), 50),
});
type Failed = ReturnType<typeof parseFailed>;

/** For so long, a look counts when Git has nothing new. */
const freshMs = 20_000;

/** This machine itself: makes it what its machine.toml says, and tells how it is. */
export class OwnMachine {
  private readonly options: OwnMachineOptions;
  private readonly settings: MachineSettings;
  /** What it said last. Undefined until the first look, because nobody knows anything before. */
  private state: MachineState | undefined;
  private readonly looks = new Newest<{
    found?: MachineLook & { at: string };
    /** Why it can't tell what differs. */
    problem?: string;
  }>();
  /** Why some of the secrets of the machine are missing. */
  private secretsProblem: string | undefined;
  private told = "";
  private failed: Failed | undefined;
  private readonly failedPath: string;
  /** What Git had at the last look, and when that was. */
  private lookedWith = "";
  private lookedAt = -Infinity;

  constructor(options: OwnMachineOptions) {
    this.options = options;
    this.settings = options.makeSettings(async () => {
      const { problem, ...files } = await options.readFiles();
      this.secretsProblem = problem;
      return files;
    });
    this.failedPath = join(options.folder, "machine", "failed.json");
    this.failed = readJson(this.failedPath, parseFailed as Shape<Failed>);
  }

  /** Before the apps, because they need the pools. A machine in trouble must not keep them from running. */
  async recover(): Promise<void> {
    try {
      const { done, failed } = await this.settings.recover();
      for (const title of done) console.log(`${title}: done at the start.`);
      for (const { title, problem } of failed) {
        console.error(`${title}: ${problem}`);
      }
      // Whoever has begun it hears only that it was interrupted. This says what became of it.
      const network = failed.filter(({ topic }) => topic === "network");
      if (network.length > 0) this.remember(network);
    } catch (error) {
      console.error("Couldn't get the machine ready:", error);
    }
    // From here on, whoever looks at the machine also hears what was found.
    await this.tellNow().catch((error) =>
      console.error("Couldn't read the state of the machine:", error),
    );
  }

  /** Looks after the machine until `signal` ends it. */
  async watch(signal: AbortSignal): Promise<void> {
    void this.look().catch(() => {});
    await this.settings.watch((state) => {
      this.state = state;
      this.tell();
    }, signal);
  }

  /** After a look at Git. An update asks Git every few seconds, and a look at a whole machine takes longer. */
  async lookAgain(): Promise<void> {
    const files = await this.options.readFiles().then(JSON.stringify, () => "");
    const age = performance.now() - this.lookedAt;
    if (files === this.lookedWith && age < freshMs) return;
    this.lookedWith = files;
    await this.look();
  }

  /** The next look at Git also looks at the machine, because somebody may just have changed it, like opened a pool. */
  forgetLook(): void {
    this.lookedAt = -Infinity;
  }

  /** Compares the machine with what the copy of the config repo has now. */
  async look(): Promise<void> {
    this.lookedAt = performance.now();
    const keep = this.looks.begin();
    try {
      const found = await this.settings.look();
      keep({ found: { ...found, at: new Date().toISOString() } });
    } catch (error) {
      if (!(error instanceof AgentProblem)) throw error;
      keep({ problem: error.message });
    } finally {
      this.tell();
    }
  }

  /** Reads everything again, so that whoever hears of the end of a change also sees its effect. */
  async tellNow(isNewLine = false): Promise<void> {
    if (isNewLine) this.told = "";
    this.state = await this.settings.state();
    this.tell();
  }

  findPlaces = () => this.settings.findPlaces();
  openConsole: MachineSettings["openConsole"] = (name, size) =>
    this.settings.openConsole(name, size);

  /** Keeps the changes that would be undone otherwise. */
  async keep(): Promise<void> {
    try {
      await this.settings.keep();
    } finally {
      // Also when it was too late, so that the den doesn't offer it any more.
      await this.look().catch((error) =>
        console.error("Couldn't look at the machine again:", error),
      );
      await this.tellNow();
    }
  }

  /** Whether the network changes, which takes the connection away for a moment. */
  changesNetwork(seen: string): boolean {
    const found = this.looks.value?.found;
    return (
      found?.id !== seen ||
      found.changes.some(({ topic }) => topic === "network")
    );
  }

  async change(request: OwnRequest, step: Step): Promise<void> {
    if (request.kind === "control-vm") {
      return await this.settings.controlVm(request.vm, request.action, step);
    }
    if (request.kind === "save-vm") {
      return await this.settings.saveVm(request.vm);
    }
    if (request.kind === "undo-vm") {
      return await this.settings.undoVm(request.vm, request.state, step);
    }
    if (request.kind === "delete-vm-state") {
      return await this.settings.deleteVmState(request.vm, request.state);
    }
    if (request.kind === "delete-vm") {
      step(`Deleting ${request.vm}`);
      return await this.settings.deleteVm(request.vm, request.disk);
    }
    let result: MachineResult;
    try {
      result = await this.settings.apply(request.seen, step);
    } finally {
      // Also when it was refused, so that the person sees why.
      await this.look().catch((error) =>
        console.error("Couldn't look at the machine again:", error),
      );
    }
    this.remember(result.failed);
    if (result.failed.length === 0) return;
    throw new MachineProblem(
      result.failed
        .map(({ title, problem }) => `${title}: ${problem}`)
        .join("\n"),
    );
  }

  /** How a change ended that was interrupted together with the service. `recover` has to be over. */
  async endingOf(
    request: OwnRequest,
  ): Promise<{ status: "succeeded" } | { status: "failed"; problem: string }> {
    if (request.kind !== "apply-machine" && request.kind !== "control-vm") {
      const left = {
        "delete-vm": "Some of the VM may still be there.",
        "save-vm": "Look at its snapshots, and try again if you need to.",
        "delete-vm-state":
          "Look at its snapshots, and try again if you need to.",
        "undo-vm": "Look at the VM, and go back again.",
      }[request.kind];
      return {
        status: "failed",
        problem: `SnakeDen's program on the machine was restarted before this was done. ${left}`,
      };
    }
    const isDone =
      request.kind === "apply-machine"
        ? await this.isAsWanted()
        : isIn(request.action, await this.stateOf(request.vm));
    if (isDone) return { status: "succeeded" };
    const next =
      request.kind === "apply-machine"
        ? "Look at the changes that are left, and apply them again."
        : "Look at the VM, and try again if you need to.";
    return {
      status: "failed",
      problem: `SnakeDen's program on the machine was restarted before this was done. ${next}`,
    };
  }

  current(): OwnState {
    const { state, secretsProblem, failed } = this;
    const { found, problem } = this.looks.value ?? {};
    // What went right later on isn't news any more.
    const left = failed?.changes.filter(
      ({ title }) =>
        !found || found.changes.some((change) => change.title === title),
    );
    return fitOwnState({
      now: new Date().toISOString(),
      ...(problem && { problem }),
      ...(found && {
        look: {
          id: found.id,
          file: found.file,
          format: machineFormat,
          at: found.at,
          changes: found.changes,
          problems: [
            ...(secretsProblem ? [secretsProblem] : []),
            ...found.problems.map(({ text }) => text),
          ],
          ...(found.isOnlyShown && { isOnlyShown: true }),
        },
      }),
      ...(failed &&
        left!.length > 0 && { failed: { ...failed, changes: left! } }),
      ...(state ?? nothing),
      ...this.options.more?.(),
    });
  }

  /** Undefined until the first look. */
  vms = () => this.state?.vms;

  /** False when nobody knows. */
  isOnBattery = () => this.state?.ups?.power === "battery";

  /** What `more` says has changed. */
  hasMore(): void {
    this.tell();
  }

  private async isAsWanted(): Promise<boolean> {
    await this.look();
    return this.looks.value?.found?.changes.length === 0;
  }

  private async stateOf(vm: string): Promise<VmState["state"] | undefined> {
    const { vms } = await this.settings.state();
    return vms.find(({ name }) => name === vm)?.state;
  }

  private remember(failed: MachineResult["failed"]): void {
    this.failed = {
      at: new Date().toISOString(),
      changes: failed.slice(0, 50).map(({ title, problem }) => ({
        title: shorten(title, 300),
        problem: shorten(problem, 1500),
      })),
    };
    writeSafely(this.failedPath, JSON.stringify(this.failed));
  }

  private tell(): void {
    // Before that, it would look like a machine that has nothing.
    if (!this.state) return;
    const { now: _, look, ...rest } = this.current();
    const said = JSON.stringify([rest, look?.id, look?.file, look?.problems]);
    if (said === this.told) return;
    this.told = said;
    this.options.tell(this.current());
  }
}

const nothing: MachineState = {
  ...{ missingPools: [], shares: [], exports: [] },
  ...{ snapshots: [], vms: [], news: [] },
};

/** A restart can't be told from one that never began. */
const isIn = (
  action: "start" | "stop" | "restart",
  state: VmState["state"] | undefined,
) =>
  (action === "start" && state === "running") ||
  (action === "stop" && state === "stopped");

export type OwnMachineOptions = {
  /** Everything that the agent keeps is there. */
  folder: string;
  readFiles(): Promise<MachineFiles>;
  makeSettings(
    readConfig: () => Promise<Pick<MachineFiles, "toml" | "secrets">>,
  ): MachineSettings;
  /** What somebody else knows about the machine. */
  more?(): Pick<OwnState, "dns" | "tokens" | "untestedDisks" | "comeback">;
  tell(state: OwnState): void;
};
