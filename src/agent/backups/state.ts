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
  /** It's being made, so what is there can be incomplete. */
  isNew: optional(flag),
  /** When the last run began and ended, whether it worked or not. */
  startedAt: optional(word),
  endedAt: optional(word),
  goodAt: optional(word),
  /** How many runs in a row went wrong. */
  failures: optional(whole()),
  /** Newest first. */
  results: list(parseResult),
  /** From when the newest backup of each item is that can be trusted. */
  good: list(object({ item: parseItem, at: word, bytes: whole() }), 1000),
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
  /** The newest backup is from the future. */
  clock: optional(sentences),
  /** When the disk was plugged in the last time. */
  seenAt: optional(word),
});
export type TargetState = ReturnType<typeof parseTarget>;

const parseVm = object({
  name: word,
  since: word,
  startedAt: optional(word),
  goodAt: optional(word),
  problem: optional(sentences),
});
export type VmState = ReturnType<typeof parseVm>;

const parseState = object({
  targets: list(parseTarget),
  vms: list(parseVm),
  /** Files that are being restored next to others. They are incomplete until they have their name. */
  halfRestored: list(path, 1000),
  /** Snapshots of apps that only exist for a restore, as "app/id". */
  borrowed: list(word, 1000),
});
type State = ReturnType<typeof parseState>;

const nothing = (): State => ({
  targets: [],
  vms: [],
  halfRestored: [],
  borrowed: [],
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

  vm(name: string): VmState {
    const known = this.state.vms.find((one) => one.name === name);
    return known ?? { name, since: "" };
  }

  updateVm(name: string, change: Partial<VmState>): VmState {
    const next = { ...this.vm(name), ...change, name };
    const now = { ...next, since: next.since || new Date().toISOString() };
    const others = this.state.vms.filter((one) => one.name !== name);
    this.save({ vms: [...others, now].slice(-100) });
    return now;
  }

  /** What has to be cleared away when nobody finishes it. */
  get leftovers(): Pick<State, "halfRestored" | "borrowed"> {
    const { halfRestored, borrowed } = this.state;
    return { halfRestored, borrowed };
  }

  updateLeftovers(change: Partial<Pick<State, "halfRestored" | "borrowed">>) {
    this.save(change);
  }

  private save(change: Partial<State>): void {
    const json = JSON.stringify({ ...this.state, ...change });
    // What can't be read again must not replace what can.
    this.state = parseState(JSON.parse(json));
    writeSafely(this.path, json);
  }
}
