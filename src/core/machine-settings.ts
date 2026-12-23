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
   * Carries `edit` out on what Git has at that moment, and then makes the machine so. Throws at once when
   * `edit` finds a mistake.
   */
  async change(
    edit: (text: string) => Changed,
    message: string,
    progress: Progress,
    secrets: { name: string; value: string }[] = [],
  ): Promise<void> {
    await this.driver.changeMachine(
      this.id,
      async () => {
        if (secrets.length > 0) progress.step("Encrypting the password");
        const sealed =
          secrets.length > 0
            ? await this.driver.sealMachineSecrets(this.id, secrets)
            : undefined;
        progress.step("Saving it in Git");
        let text = "";
        await this.github.changeFiles(
          [
            ...(sealed
              ? [{ file: sealed.file, change: () => sealed.text }]
              : []),
            {
              file: this.driver.machineFile(this.id),
              change: (before) => (text = orProblem(edit(before))),
            },
          ],
          message,
        );
        return text;
      },
      progress,
    );
  }
}

/** The new text, or a `Problem` with the mistake. */
export function orProblem(changed: Changed): string {
  if ("mistake" in changed) throw new Problem(changed.mistake, 409);
  return changed.text;
}
