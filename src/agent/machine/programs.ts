import { isMissing } from "../disks.ts";
import type { Run } from "../run.ts";
import { MachineProblem } from "./types.ts";

type Options = Parameters<Run>[1];

/** Runs a program that has to succeed. The sentence says for people what didn't work. */
export async function must(
  run: Run,
  command: string[],
  sentence: string,
  options?: Options,
): Promise<string> {
  const { code, out, error } = await run(command, options).catch(
    (reason: unknown) => {
      if (isMissing(reason)) {
        throw new MachineProblem(
          `${sentence} The program ${command[0]} is missing.`,
        );
      }
      console.error(`Couldn't run ${command[0]}:`, reason);
      throw new MachineProblem(`${sentence} ${command[0]} took too long.`);
    },
  );
  if (code === 0) return out;
  const reason = error.trim().split("\n").at(-1)?.slice(0, 300);
  throw new MachineProblem(
    reason ? `${sentence} ${command[0]} says: ${reason}` : sentence,
  );
}

/** What it says, or nothing when it failed or isn't there. */
export async function ask(
  run: Run,
  command: string[],
  options?: Options,
): Promise<string | undefined> {
  try {
    const { code, out } = await run(command, options);
    return code === 0 ? out : undefined;
  } catch {
    return undefined;
  }
}

export const lines = (text = "") => text.split("\n").filter(Boolean);

/** Services that belong together, such as the parts of NUT. */
export class Service {
  constructor(
    private readonly run: Run,
    private readonly units: string[],
    /** For people, such as "file sharing". */
    private readonly name: string,
    /** Units that do something once and end. They start with the others, but never run for long. */
    private readonly once: string[] = [],
  ) {}

  /** Everything runs, and starts with the machine. */
  isOn = async () => (await this.states()).every((on) => on === "both");
  /** Whether somebody could use it now, also when it doesn't start with the machine. */
  isRunning = async () =>
    (await Promise.all(this.units.map((unit) => this.look(unit)))).some(
      ({ runs }) => runs,
    );
  isOff = async () => (await this.states()).every((on) => on === "none");

  async turnOn(): Promise<void> {
    if (await this.isOn()) return;
    await this.call("start", ["enable", "--now"], this.all);
  }
  async turnOff(): Promise<void> {
    if (await this.isOff()) return;
    await this.call("stop", ["disable", "--now"], this.all);
  }
  /** Reads its files again, without letting go of anybody. */
  reload = () => this.call("reload", ["reload"]);
  restart = () => this.call("restart", ["restart"]);

  private states(): Promise<("both" | "one" | "none")[]> {
    return Promise.all(
      this.units.map(async (unit) => {
        const { runs, starts } = await this.look(unit);
        return runs && starts ? "both" : runs || starts ? "one" : "none";
      }),
    );
  }

  private async look(
    unit: string,
  ): Promise<{ runs: boolean; starts: boolean }> {
    const properties = "--property=ActiveState,UnitFileState";
    const command = ["systemctl", "show", properties, unit];
    const state = (await ask(this.run, command)) ?? "";
    return {
      runs: /^ActiveState=(active|activating|reloading)$/m.test(state),
      starts: /^UnitFileState=enabled$/m.test(state),
    };
  }

  private get all() {
    return [...this.once, ...this.units];
  }

  private async call(
    verb: string,
    command: string[],
    units = this.units,
  ): Promise<void> {
    await must(
      this.run,
      ["systemctl", ...command, ...units],
      `Couldn't ${verb} ${this.name}.`,
      { timeoutMs: 3 * 60_000 },
    );
  }
}
