import { mkdirSync } from "node:fs";
import {
  flag,
  list,
  object,
  oneOf,
  optional,
  type Shape,
  text,
  whole,
} from "../shape.ts";
import { readJson, writeSafely } from "../store.ts";
import type { BackupLayout } from "./layout.ts";
import type { BackupResult, Item, TestResult } from "./types.ts";

const keptResults = 20;

const word = text(300);
const path = text(4096);
const sentences = text(2000);

const parseItemFields = object({
  kind: oneOf("app", "folder", "machine"),
  app: optional(word),
  path: optional(path),
});
export const parseItem: Shape<Item> = (value) => {
  const { kind, app, path } = parseItemFields(value);
  if (kind === "machine") return { kind };
  return kind === "app"
    ? { kind, app: word(app) }
    : { kind, path: sentences(path) };
};

const parseResult: Shape<BackupResult> = object({
  id: word,
  target: word,
  startedAt: word,
  endedAt: word,
  succeeded: flag,
  interrupted: optional((value: unknown): true | undefined =>
    value === true ? true : undefined,
  ),
  message: optional(sentences),
  items: list(
    object({
      item: parseItem,
      backup: optional(word),
      bytes: optional(whole()),
      addedBytes: optional(whole()),
      problem: optional(sentences),
      note: optional(sentences),
    }),
    1000,
  ),
});

const parseTest: Shape<TestResult> = object({
  at: word,
  succeeded: flag,
  item: parseItem,
  backup: word,
  message: sentences,
});

const parseTarget = object({
  name: word,
  /** Since when machine.toml has it. */
  since: word,
  /** Names where it is. The rest is only about this place. */
  place: optional(word),
  /** The id of the repository there. Another one, or none, would mean that the backups are gone. */
  repository: optional(word),
  /** When the last run began and ended, whether it worked or not. */
  startedAt: optional(word),
  endedAt: optional(word),
  goodAt: optional(word),
  /** How many runs in a row went wrong. */
  failures: optional(whole()),
  /** Newest first. */
  results: list(parseResult),
  /** From when the newest backup of each item is that can be trusted. */
  good: list(
    object({
      item: parseItem,
      at: word,
      bytes: whole(),
      note: optional(sentences),
    }),
    1000,
  ),
  checkedAt: optional(word),
  /** Which part of the data was read last, counted from 1. */
  checkedPart: optional(whole()),
  /** What a check has found. */
  damage: optional(sentences),
  /** It shows only when the data is read again, so an ordinary check doesn't see that it's gone. */
  isDamagedInside: optional(flag),
  prunedAt: optional(word),
  bytes: optional(whole()),
  test: optional(parseTest),
  /** The backups that are dated in the future. */
  future: optional(list(word, 1000)),
  /** When the disk was plugged in the last time. */
  seenAt: optional(word),
});
export type TargetState = ReturnType<typeof parseTarget>;

const parseVm = object({
  name: word,
  /** The source disk and copy place that the rest of this entry belongs to. Missing in an older state. */
  disk: optional(word),
  to: optional(word),
  since: word,
  startedAt: optional(word),
  goodAt: optional(word),
  problem: optional(sentences),
});
type StoredVm = ReturnType<typeof parseVm>;
export type VmIdentity = { name: string; disk: string; to: string };
export type VmState = Omit<StoredVm, "disk" | "to"> & {
  disk: string;
  to: string;
};
const isVm = (one: StoredVm, vm: VmIdentity): one is VmState =>
  one.name === vm.name &&
  one.disk === vm.disk &&
  one.to === vm.to &&
  one.disk !== undefined &&
  one.to !== undefined;

const parseState = object({
  targets: list(parseTarget),
  vms: list(parseVm),
  /**
   * Files that are being restored next to others: the folder that nobody else can move, the way from there
   * and the name. They are incomplete until they get another name.
   */
  halfRestored: list(object({ top: path, inside: path, name: word }), 1000),
});
export type HalfRestored = ReturnType<
  typeof parseState
>["halfRestored"][number];
type State = ReturnType<typeof parseState>;

const nothing = (): State => ({
  targets: [],
  vms: [],
  halfRestored: [],
});

/** What the machine remembers about its backups. The targets themselves know which backups there are. */
export class BackupState {
  private readonly path: string;
  private state: State;

  constructor(layout: BackupLayout) {
    mkdirSync(layout.top, { recursive: true, mode: 0o700 });
    this.path = layout.state;
    // Backups go on without it, because everything that can't be lost is in the targets.
    this.state = readJson(this.path, parseState) ?? nothing();
  }

  target(name: string): TargetState {
    const known = this.state.targets.find((one) => one.name === name);
    return known ?? { name, since: "", results: [], good: [] };
  }

  updateTarget(name: string, change: Partial<TargetState>): TargetState {
    const { results, ...rest } = { ...this.target(name), ...change, name };
    const now = {
      ...rest,
      since: rest.since || new Date().toISOString(),
      results: results.slice(0, keptResults),
    };
    const others = this.state.targets.filter((one) => one.name !== name);
    this.save({ targets: [...others, now].slice(-100) });
    return now;
  }

  /**
   * Gives state from before VM entries named their disk and place to a current VM, but only when its name
   * picks exactly one VM. Otherwise nobody can tell which disk and place it was about.
   */
  adoptLegacyVms(vms: VmIdentity[]): void {
    const isLegacy = (one: StoredVm) =>
      one.disk === undefined || one.to === undefined;
    if (!this.state.vms.some(isLegacy)) return;
    const kept = this.state.vms.filter((one) => !isLegacy(one));
    let changed = false;
    for (const old of this.state.vms.filter(isLegacy)) {
      changed = true;
      const candidates = vms.filter((vm) => vm.name === old.name);
      if (candidates.length !== 1) continue;
      const vm = candidates[0]!;
      if (kept.some((one) => isVm(one, vm))) continue;
      kept.push({ ...old, disk: vm.disk, to: vm.to });
    }
    if (changed) this.save({ vms: kept.slice(-100) });
  }

  vm(vm: VmIdentity): VmState {
    const known = this.state.vms.find((one) => isVm(one, vm));
    return known ?? { name: vm.name, disk: vm.disk, to: vm.to, since: "" };
  }

  updateVm(vm: VmIdentity, change: Partial<VmState>): VmState {
    const next = {
      ...this.vm(vm),
      ...change,
      name: vm.name,
      disk: vm.disk,
      to: vm.to,
    };
    const now = { ...next, since: next.since || new Date().toISOString() };
    const others = this.state.vms.filter((one) => !isVm(one, vm));
    this.save({ vms: [...others, now].slice(-100) });
    return now;
  }

  get halfRestored(): HalfRestored[] {
    return this.state.halfRestored;
  }

  set halfRestored(halfRestored: HalfRestored[]) {
    this.save({ halfRestored });
  }

  private save(change: Partial<State>): void {
    const json = JSON.stringify({ ...this.state, ...change });
    // What can't be read again must not replace what can.
    this.state = parseState(JSON.parse(json));
    writeSafely(this.path, json);
  }
}
