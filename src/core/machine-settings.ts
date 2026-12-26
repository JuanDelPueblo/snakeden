import { contentId } from "./content-id.ts";
import type { Changed } from "../config/change-machine.ts";
import {
  type MachinesDriver,
  Problem,
  type Progress,
  type UpdatesDriver,
} from "./drivers.ts";
import type { LiveState } from "./state.ts";

/** How SnakeDen changes the settings of one machine: with one commit, and then on the machine. */
export class MachineSettings {
  readonly name: string;
  private readonly github: UpdatesDriver;
  readonly driver: MachinesDriver;

  constructor(
    state: LiveState,
    readonly id: string,
  ) {
    const machine = state.read().machines.find((one) => one.id === id);
    if (!machine) throw new Problem("This machine doesn't exist anymore.", 404);
    this.name = machine.name;
    const driver = state.machinesDriver(id);
    const github = state.updatesDriver();
    if (!driver || !github) {
      throw new Problem(
        `SnakeDen can't change ${machine.name}. That needs GitHub and SnakeDen's system on the machine.`,
        409,
      );
    }
    this.driver = driver;
    this.github = github;
  }

  /** The text of its machine.toml. */
  async read(): Promise<string> {
    const [file] = await this.github.readFiles([
      this.driver.machineFile(this.id),
    ]);
    return file!.text;
  }

  /** The names of the secrets that Git has for the machine. SOPS only encrypts what they hold. */
  async secretNames(): Promise<Set<string>> {
    const file = this.driver
      .machineFile(this.id)
      .replace(/machine\.toml$/, "secrets.env");
    const [found] = await this.github
      .readFiles([file])
      .catch((error: unknown) => {
        if (error instanceof Problem && error.status === 404) return [];
        throw error;
      });
    const names = found?.text.matchAll(/^(\w+)=./gm) ?? [];
    return new Set([...names].map(([, name]) => name!));
  }

  /**
   * Carries `edit` out on the settings that the machine has, and then makes the machine so. Throws at once
   * when `edit` finds a mistake. When the machine can't do it, the new settings stay in Git.
   */
  async change(
    edit: (text: string) => Changed,
    message: string,
    progress: Progress,
    secrets: Secret[] = [],
  ): Promise<void> {
    const now = await this.read();
    // Nothing would arrive on the machine, however long somebody waits.
    if (secrets.length === 0 && orProblem(edit(now)) === now) return;
    const saved: Saved = {};
    try {
      await this.save(edit, message, progress, secrets, saved);
    } catch (error) {
      if (!(error instanceof Problem) || saved.after === undefined) throw error;
      throw new Problem(
        `${error.message} The new settings are in Git. Try again under "Config changes".`,
        error.status,
      );
    }
  }

  /**
   * The same for something new. When the machine can't do it, Git gets the settings from before again, and
   * `clear` takes away what is left of it on the machine. Otherwise, nothing else about this machine could
   * change until somebody has corrected it by hand.
   */
  async add(
    edit: (text: string) => Changed,
    message: string,
    progress: Progress,
    clear: () => Promise<void>,
    secrets: Secret[] = [],
  ): Promise<void> {
    return this.changeOrRevert(edit, message, progress, { clear, secrets });
  }

  /** A failed switch should reconnect the original disk. Neither disk is disposable. */
  async switchDisk(
    edit: (text: string) => Changed,
    message: string,
    progress: Progress,
    disk: DiskSwitch,
  ): Promise<void> {
    return this.changeOrRevert(edit, message, progress, { disk });
  }

  private async changeOrRevert(
    edit: (text: string) => Changed,
    message: string,
    progress: Progress,
    {
      clear,
      secrets = [],
      disk,
    }: { clear?: () => Promise<void>; secrets?: Secret[]; disk?: DiskSwitch },
  ): Promise<void> {
    const saved: Saved = {};
    try {
      await this.save(edit, message, progress, secrets, saved, disk);
    } catch (error) {
      const original = disk?.original;
      const { before, after } = saved;
      if (!(error instanceof Problem) || after === undefined) throw error;
      progress.fail?.();
      try {
        progress.step(
          original ? "Restoring previous settings" : "Taking it back",
        );
        if (
          original &&
          !(await this.driver.findPlaces(this.id)).disks.includes(original)
        ) {
          // The old settings could create a blank disk in place of a missing one.
          throw new Problem(
            `The original disk ${original} is missing. The new settings are in Git.`,
            409,
          );
        }
        const back = (text: string) =>
          text === after
            ? { text: before! }
            : { mistake: "Git has newer settings for this machine by now." };
        await this.save(
          back,
          `Take back: ${message}`,
          progress,
          [],
          {},
          "revert",
        );
        await clear?.();
      } catch (problem) {
        if (!(problem instanceof Problem)) throw problem;
        throw new Problem(
          `${error.message} Taking it back didn't work either. ${problem.message} Look under "Config changes".`,
          error.status,
        );
      }
      throw new Problem(
        original
          ? `${error.message} SnakeDen restored the previous settings. Check the VM on ${original}.`
          : `${error.message} Everything is as before, so you can try again.`,
        error.status,
      );
    }
  }

  private async save(
    edit: (text: string) => Changed,
    message: string,
    progress: Progress,
    secrets: Secret[],
    /** Says what Git had and has, as soon as that is there. */
    saved: Saved,
    mode?: "revert" | DiskSwitch,
  ): Promise<void> {
    await this.driver.changeMachine(
      this.id,
      async (seen) => {
        // Copy only after the machine has checked Git, while its queue excludes other edits.
        if (mode && mode !== "revert") await mode.prepare(seen);
        if (secrets.length > 0) progress.step("Encrypting the password");
        const sealed =
          secrets.length > 0
            ? await this.driver.sealMachineSecrets(this.id, secrets)
            : undefined;
        progress.step("Saving it in Git");
        let before = "";
        let after = "";
        /** Nobody may agree to what somebody else has pushed in the meantime. */
        const check = (text: string, seen: string) => {
          if ((text === "" ? "" : contentId(text)) !== seen) throw newer();
        };
        await this.github.changeFiles(
          [
            ...(sealed
              ? [
                  {
                    file: sealed.file,
                    change(text: string) {
                      check(text, sealed.seen);
                      return sealed.text;
                    },
                  },
                ]
              : []),
            {
              file: this.driver.machineFile(this.id),
              change(text: string) {
                if (contentId(text) !== seen) throw newer();
                before = text;
                return (after = orProblem(edit(text)));
              },
            },
          ],
          message,
        );
        Object.assign(saved, { before, after });
        return after;
      },
      progress,
      mode === "revert" ? true : undefined,
    );
  }
}

type DiskSwitch = {
  original: string;
  prepare: (seen: string) => Promise<void>;
};
type Secret = { name: string; value: string };
type Saved = { before?: string; after?: string };

const newer = () =>
  new Problem(
    "Somebody has changed the settings of this machine in Git right now. Look at that first, and try again.",
    409,
  );

/** The new text, or a `Problem` with the mistake. */
export function orProblem(changed: Changed): string {
  if ("mistake" in changed) throw new Problem(changed.mistake, 409);
  return changed.text;
}
