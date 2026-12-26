import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newKeyPair } from "./seal.ts";
import { JobStore, type State, Store, writeSafely } from "./store.ts";

let folder: string;
beforeEach(() => {
  folder = join(mkdtempSync(join(tmpdir(), "agent-store-")), "snakeden");
});
afterEach(() => rmSync(join(folder, ".."), { recursive: true }));

const newState = (): State => ({
  addresses: ["https://den.example.com"],
  given: "https://den.example.com",
  machineId: "home-server",
  denKey: newKeyPair().publicKey,
  keys: newKeyPair(),
});

test("keeps the keys for root alone", () => {
  const state = newState();
  new Store(folder).save(state);
  expect(new Store(folder).read()).toEqual(state);
  expect(statSync(folder).mode & 0o777).toBe(0o700);
  expect(statSync(join(folder, "state.json")).mode & 0o777).toBe(0o600);
});

test("closes a folder that was open to everybody", () => {
  mkdirSync(folder);
  chmodSync(folder, 0o777);
  new Store(folder).keysFor("one");
  expect(statSync(folder).mode & 0o777).toBe(0o700);
});

test("survives a file that was only half written", () => {
  const store = new Store(folder);
  expect(store.read()).toBeUndefined();
  const state = newState();
  store.save(state);
  const path = join(folder, "state.json");
  writeFileSync(path, JSON.stringify(state).slice(0, 100));
  expect(store.read()).toEqual(state);
  writeFileSync(join(folder, "state.copy.json"), "");
  expect(() => store.read()).toThrow("damaged");
});

test("doesn't use keys that don't belong together", () => {
  const store = new Store(folder);
  const state = newState();
  const keys = { ...state.keys, publicKey: newKeyPair().publicKey };
  store.save({ ...state, keys });
  expect(() => store.read()).toThrow("damaged");
});

test("the same command uses the same keys, and another one makes new ones", () => {
  const first = new Store(folder).keysFor("one");
  expect(new Store(folder).keysFor("one")).toEqual(first);
  expect(new Store(folder).keysFor("two")).not.toEqual(first);
  writeFileSync(join(folder, "pending.json"), "{");
  expect(new Store(folder).keysFor("two").publicKey).toHaveLength(43);
});

test("an address never lands in the state of a later join", () => {
  const store = new Store(folder);
  const old = newState();
  const state = newState();
  store.save(state);
  store.saveAddresses(old, ["https://old.example.com"]);
  expect(store.read()).toEqual(state);
});

test("remembers the last 20 jobs, and none twice", () => {
  const jobs = new JobStore(folder);
  const request = { kind: "report", findUpdates: false } as const;
  expect(jobs.add("still-running", request, false)).toBe(true);
  for (let i = 1; i <= 25; i++) {
    expect(jobs.add(`job-${i}`, request, false)).toBe(true);
    jobs.change(`job-${i}`, { status: "succeeded" });
  }
  expect(jobs.add("job-25", request, false)).toBe(false);
  const ids = jobs.list().map(({ id }) => id);
  expect(ids).toHaveLength(20);
  expect(ids[0]).toBe("still-running");
  expect(ids.at(-1)).toBe("job-25");
});

test("a damaged job counts as failed and never starts", () => {
  const jobs = new JobStore(folder);
  const request = { kind: "leave" } as const;
  jobs.add("one", request, false);
  writeFileSync(join(folder, "jobs", "one.json"), '{"number":1');
  expect(jobs.list()).toEqual([]);
  expect(jobs.read("one")?.status).toBe("failed");
  expect(jobs.begin("one")).toBeUndefined();
  expect(jobs.add("one", request, false)).toBe(false);
});

test("the final job report preserves a successful recovery after a failed update", () => {
  const jobs = new JobStore(folder);
  jobs.add("one", { kind: "app-action", app: "wiki", action: "start" }, false);
  jobs.begin("one");
  const step = "Restoring";
  jobs.change("one", {
    step,
    recovery: { failedAt: "Checking", status: "running" },
  });
  const recovery = { failedAt: "Checking", status: "succeeded" } as const;
  jobs.change("one", { step, recovery });
  jobs.change("one", { status: "failed", problem: "The new version failed." });
  expect(new JobStore(folder).list()).toMatchObject([
    { status: "failed", step, recovery },
  ]);
});

test("a job begins only once, and long texts are cut to what the den accepts", () => {
  const jobs = new JobStore(folder);
  jobs.add("one", { kind: "leave" }, false);
  expect(jobs.begin("one")).toEqual({ kind: "leave" });
  expect(jobs.begin("one")).toBeUndefined();
  const job = jobs.change("one", {
    status: "failed",
    problem: "x".repeat(2000),
  });
  expect(job.problem).toHaveLength(1500);
  expect(() => jobs.read("../state")).toThrow();
});

test("a disk that takes only a part of a file doesn't damage the old one", () => {
  const path = join(folder, "file");
  writeSafely(path, "old");
  const { writeSync } = fs;
  // This is how Linux writes to a disk that is almost full.
  const write = spyOn(fs, "writeSync").mockImplementation(((
    file: number,
    bytes: Buffer,
    offset: number,
  ) =>
    writeSync(
      file,
      bytes,
      offset,
      Math.min(2, bytes.length - offset),
    )) as never);
  try {
    writeSafely(path, "all of it, é");
    expect(fs.readFileSync(path, "utf8")).toBe("all of it, é");
    write.mockImplementation((() => 0) as never);
    expect(() => writeSafely(path, "more")).toThrow("Can't write all");
    expect(fs.readFileSync(path, "utf8")).toBe("all of it, é");
    expect(fs.readdirSync(folder)).toEqual(["file"]);
  } finally {
    write.mockRestore();
  }
});
