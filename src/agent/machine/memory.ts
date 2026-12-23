import { existsSync } from "node:fs";
import { join } from "node:path";
import { flag, list, object, oneOf, optional, text } from "../shape.ts";
import { readJson, writeSafely } from "../store.ts";
import { readOptional } from "./files.ts";
import { MachineProblem } from "./types.ts";

const word = text(300);
const sentences = text(2000);

const parseMemory = object({
  /** Users that the agent has given a password for shares. */
  shareUsers: list(word, 1000),
  /** What the parts of NUT sign in to each other with. */
  upsPassword: optional(word),
  /** The hardware address of the network card that holds the address of the machine. */
  card: optional(word),
  /** New network settings that are being tried. */
  trial: optional(
    object({
      /** "trying": the old ones come back. "proven": the den was reached, and they stay. */
      phase: oneOf("trying", "proven"),
      /** The name that NetworkManager has given to the settings from before. */
      checkpoint: optional(word),
      card: word,
      /** The names of the new files. */
      files: list(word),
      /** What VMs and others had connected to the bridge before. */
      ports: list(object({ name: word, bridge: word }), 1000),
    }),
  ),
  /** The agent has made VMs here. Incus isn't woken up without a reason. */
  hasVms: optional(flag),
  /** VMs that are being changed, and have to run afterwards. `at` is when that began. */
  vmsToStart: list(object({ name: word, at: word })),
  /** The disks of VMs that machine.toml doesn't have any more, until somebody deletes these. */
  leftDisks: optional(list(object({ vm: word, disk: word }), 100)),
  /** VMs whose disk is being made what it was. Until that is done, it's half of both, and must not start. */
  goingBack: optional(list(word, 100)),
  /** How each of them was before, for whoever goes on after an interruption. */
  goingBackFrom: optional(
    list(object({ vm: word, autostart: flag, ran: flag }), 100),
  ),
  /** Parts whose files were written, while the program that reads them may not know it yet. */
  unfinished: list(word),
  /**
   * Shares whose rights have changed, until everybody who had them open has lost that. The new file is there
   * already then, so it doesn't say anymore what was different.
   */
  sharesToClose: optional(list(word, 1000)),
  /** Where each VM was reached last, for people who look for one that is off. */
  vmAddresses: optional(
    list(object({ vm: word, mac: word, address: word }), 100),
  ),
  /** What the agent has done by itself, and how it went. */
  tasks: list(
    object({ key: text(1000), at: word, problem: optional(sentences) }),
    1000,
  ),
  /** The last line of the journal that was read. */
  cursor: optional(text(1000)),
  /** What it had to say in the last day, newest first. */
  news: optional(
    list(
      object({
        at: word,
        about: oneOf("pool", "disk"),
        name: word,
        text: sentences,
        isUrgent: flag,
        isGood: optional(flag),
      }),
    ),
  ),
});
export type Remembered = ReturnType<typeof parseMemory>;

/** What the agent has to know about the settings after a restart. */
export class Memory {
  private readonly path: string;
  private readonly agreedPath: string;

  constructor(folder: string) {
    this.path = join(folder, "memory.json");
    this.agreedPath = join(folder, "agreed.toml");
  }

  read(): Remembered {
    const found = readJson(this.path, parseMemory);
    // Without it, the agent would no longer know which users of shares are its own.
    if (!found && existsSync(this.path)) {
      throw new MachineProblem(`The file ${this.path} is damaged.`);
    }
    return (
      found ?? { shareUsers: [], vmsToStart: [], unfinished: [], tasks: [] }
    );
  }

  /** Afterwards it's on the disk, even if the power fails. */
  update(change: Partial<Remembered>): void {
    const json = JSON.stringify({ ...this.read(), ...change });
    // What can't be read again must not replace what can.
    parseMemory(JSON.parse(json));
    writeSafely(this.path, json);
  }

  /** The machine.toml that somebody has agreed to last. */
  agreed = (): string | undefined => readOptional(this.agreedPath);
  agree(toml: string): void {
    if (this.agreed() !== toml) writeSafely(this.agreedPath, toml);
  }

  isUnfinished = (what: string) => this.read().unfinished.includes(what);
  /** Remembers over a kill, and after a failure, that this has to be done again. */
  async finish(what: string, work: () => Promise<void>): Promise<void> {
    const others = () => this.read().unfinished.filter((one) => one !== what);
    this.update({ unfinished: [...others(), what] });
    await work();
    this.update({ unfinished: others() });
  }

  /** When something was done last, and why it failed if it did. */
  task = (key: string) => this.read().tasks.find((task) => task.key === key);
  finishTask(key: string, at: Date, problem?: string): void {
    const others = this.read().tasks.filter((task) => task.key !== key);
    const task = {
      key,
      at: at.toISOString(),
      ...(problem && { problem: problem.slice(0, 1000) }),
    };
    this.update({ tasks: [...others, task].slice(-1000) });
  }
}
