import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { AppReport } from "./apps/types.ts";
import type { VmState } from "./machine/types.ts";
import type { OwnState } from "./protocol.ts";
import {
  date,
  list,
  object,
  oneOf,
  optional,
  type Shape,
  text,
  whole,
} from "./shape.ts";
import { readJson, shorten, writeSafely } from "./store.ts";

/** The den hears of it for so long, also when it was away itself. */
const toldMs = 24 * 60 * 60_000;
const mostNames = 20;

const result = object({
  at: date,
  /** "battery": the UPS was almost empty. "cut": the machine went off without shutting down. */
  cause: oneOf("battery", "cut"),
  /** How many of them run again. */
  apps: whole(),
  vms: whole(),
  missingApps: list(text(300), mostNames),
  missingVms: list(text(300), mostNames),
});
const parseMemory = object({
  bootId: text(100),
  /** How the service ended in that run of the machine. Missing when nothing has told it to end. */
  ended: optional(oneOf("clean", "battery")),
  /** Nobody has looked yet what came back after this. */
  waiting: optional(oneOf("battery", "cut")),
  result: optional(result),
});
type Memory = ReturnType<typeof parseMemory>;

/** Finds out after an outage whether every app and VM that should run came back, and says it once. */
export class Comeback {
  private readonly path: string;
  private memory: Memory;

  constructor(private readonly options: ComebackOptions) {
    this.path = join(options.folder, "boot.json");
    const { bootId } = options;
    const before = readJson(this.path, parseMemory as Shape<Memory>);
    if (before?.bootId === bootId) {
      this.memory = { ...before, ended: undefined };
    } else {
      const cause = before && (before.ended ?? "cut");
      this.memory = {
        bootId,
        ...(cause && cause !== "clean" && { waiting: cause }),
      };
    }
    this.save();
  }

  /** What to tell the den. */
  current(): OwnState["comeback"] {
    const { result } = this.memory;
    const age = this.now().getTime() - Date.parse(result?.at ?? "");
    return Math.abs(age) < toldMs ? result : undefined;
  }

  /** The service ends. Together with a machine that shuts down, this is the last moment to say why. */
  end(isOnBattery: boolean): void {
    this.memory.ended = isOnBattery ? "battery" : "clean";
    this.save();
  }

  /** To call once the pools are open and the apps have been started. */
  async watch(signal: AbortSignal): Promise<void> {
    const { waiting: cause } = this.memory;
    if (!cause) return;
    const { read, patienceMs = 10 * 60_000, everyMs = 10_000 } = this.options;
    const end = performance.now() + patienceMs;
    while (!signal.aborted) {
      const found = await read();
      if (!found) {
        await this.wait(everyMs, signal);
        continue;
      }
      const { apps, vms } = found;
      // One that somebody has stopped stays off, and so does a VM that doesn't start by itself.
      const wanted = apps.filter(
        ({ deployed, stopped }) => deployed && !stopped,
      );
      const missingApps = wanted.filter(({ state }) => state !== "running");
      const wantedVms = vms.filter(({ autostart }) => autostart);
      const missingVms = wantedVms.filter(({ state }) => state !== "running");
      const missing = missingApps.length + missingVms.length;
      if (missing === 0 || performance.now() >= end) {
        this.memory.waiting = undefined;
        const names = (all: string[]) =>
          all.slice(0, mostNames).map((name) => shorten(name, 300));
        this.memory.result = {
          ...{ at: this.now().toISOString(), cause },
          apps: wanted.length - missingApps.length,
          vms: wantedVms.length - missingVms.length,
          missingApps: names(missingApps.map(({ about }) => about.name)),
          missingVms: names(missingVms.map(({ name }) => name)),
        };
        this.save();
        this.options.changed();
        return;
      }
      await this.wait(everyMs, signal);
    }
  }

  private async wait(ms: number, signal: AbortSignal): Promise<void> {
    await sleep(ms, undefined, { signal }).catch(() => {});
  }

  private now = () => this.options.now?.() ?? new Date();

  private save(): void {
    try {
      writeSafely(this.path, JSON.stringify(this.memory));
    } catch (error) {
      // A full disk must not keep the service from starting.
      console.error("Couldn't write down how the machine ended:", error);
    }
  }
}

export type ComebackOptions = {
  folder: string;
  /** Names one run of the machine, from its start to its end. */
  bootId: string;
  /** Undefined for as long as nobody knows. */
  read(): Promise<
    | {
        apps: Pick<AppReport, "about" | "deployed" | "stopped" | "state">[];
        vms: Pick<VmState, "name" | "autostart" | "state">[];
      }
    | undefined
  >;
  /** `current` says something else now. */
  changed(): void;
  now?: () => Date;
  /** How long the apps have to start. */
  patienceMs?: number;
  everyMs?: number;
};
