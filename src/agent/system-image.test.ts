import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bootcUpdater } from "./bootc.ts";
import {
  digestOf,
  FakeBootc,
  type FakeVersion,
  repository,
} from "./fake-bootc.ts";
import { LastLook } from "./last-look.ts";
import { compareVersions } from "../core/system-version.ts";
import { isDated, repositoryOf } from "./registry.ts";
import type { Run } from "./run.ts";

const idOf = (version: string) => digestOf(version).slice("sha256:".length);
const [first, second, third] = ["20261212", "20261222", "20261222.1"].map(
  (version): FakeVersion => ({ version }),
) as [FakeVersion, FakeVersion, FakeVersion];

let root: string;
let now: Date;
let free: number;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "system-image-"));
  now = new Date("2026-12-22T10:00:00Z");
  free = 1e11;
  spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** Runs the first version. The last one is what updates bring. */
function machine(...versions: FakeVersion[]) {
  const system = new FakeBootc(versions);
  const run: Run = (command, options) =>
    command[0] === "zpool"
      ? Promise.resolve({
          ...{ code: 0, error: "" },
          out: [
            "tank\tfeature@async_destroy\tactive",
            "tank\tfeature@block_cloning_endian\tenabled",
            "vault\tfeature@physical_rewrite\tactive",
          ].join("\n"),
        })
      : system.run(command, options);
  const steps: string[] = [];
  /** A new one each time, as after a restart of the service. */
  const updater = () =>
    bootcUpdater({
      ...{ run, look: new LastLook(root), root, now: () => now },
      freeBytes: async () => free,
    });
  return { system, updater, steps, step: (title: string) => steps.push(title) };
}

test("a new version is downloaded, and starts only when somebody wants it", async () => {
  const { system, updater, step } = machine(first);
  system.state.versions.push(second);
  const id = idOf(second.version);
  const found = await updater().findUpdates(true);
  expect(found).toMatchObject({
    runs: { name: "20261212", builtAt: "2026-12-12T04:00:00.000Z" },
    available: {
      id,
      from: "20261212",
      to: "20261222",
      since: now.toISOString(),
    },
  });
  expect(found.available).not.toHaveProperty("isDownloaded");

  await updater().download(id, step);
  expect((await updater().findUpdates(false)).available).toMatchObject({
    ...{ id, isDownloaded: true },
  });
  expect(await updater().restartNeededSince()).toBeUndefined();
  expect(await updater().lostDownload()).toBeUndefined();
  // A restart for another reason stays with the version that runs, and bootc forgets the other one.
  system.restart();
  expect(system.state.booted.version).toBe("20261212");
  expect((await updater().findUpdates(false)).available).not.toHaveProperty(
    "isDownloaded",
  );
  expect(await updater().lostDownload()).toBe(id);

  await updater().download(id, step);
  system.state.isOffline = true;
  await updater().install(id, step);
  expect(system.commands).toEqual([
    "bootc upgrade --download-only --quiet",
    "bootc upgrade --download-only --quiet",
    "bootc upgrade --from-downloaded",
  ]);
  expect(await updater().findUpdates(false)).not.toHaveProperty("available");
  system.restart();
  expect(system.state.booted.version).toBe("20261222");
  expect(await updater().previous()).toMatchObject({ name: "20261212" });
});

test("an update waits since the first one, and closes a hole however many were skipped", async () => {
  const { system, updater } = machine(first);
  system.state.versions.push(second);
  await updater().findUpdates(true);
  const since = now.toISOString();
  now = new Date("2026-12-24T10:00:00Z");
  // The fix came with the second one, and the third has it too.
  const securityAt = "2026-12-22T04:00:00Z";
  system.state.versions.push({ ...third, securityAt });
  expect((await updater().findUpdates(true)).available).toMatchObject({
    ...{ to: "20261222.1", since, isUrgent: true },
  });
  // Whoever runs the one that closed it has nothing to fear.
  system.state.booted.version = second.version;
  expect((await updater().findUpdates(true)).available).not.toHaveProperty(
    "isUrgent",
  );
});

test("without enough space, nothing is downloaded, and the page can say so", async () => {
  const { system, updater, step } = machine(first);
  system.state.versions.push(second);
  await updater().findUpdates(true);
  free = 1.24e9;
  const id = idOf(second.version);
  await expect(updater().download(id, step)).rejects.toThrow(
    "needs 5 GB of free space, and this machine has 1.2 GB",
  );
  expect(system.commands).toEqual([]);
  expect((await updater().findUpdates(false)).available?.problem).toContain(
    "Free up some space",
  );
  free = 1e11;
  await updater().download(id, step);
  expect((await updater().findUpdates(false)).available).not.toHaveProperty(
    "problem",
  );
});

test("an update without a signature is refused, and that is no usual problem", async () => {
  const { system, updater } = machine(first);
  system.state.versions.push({ ...second, isUnsigned: true });
  expect(await updater().findUpdates(true)).toMatchObject({
    ...{ isRefused: true, problem: expect.stringContaining("signature") },
  });
  system.state.isOffline = true;
  const offline = await updater().findUpdates(true);
  expect(offline.problem).toContain("can't reach");
  expect(offline).not.toHaveProperty("isRefused");
});

test("goes to an older version by its date, stays there, and goes on when asked", async () => {
  const { system, updater, step, steps } = machine(first, second, third);
  system.state.booted.version = third.version;
  const { versions } = await updater().findUpdates(true);
  expect(versions).toEqual(["20261222", "20261212"]);

  await updater().switchTo("20261212", step);
  expect(steps).toEqual([
    "Looking for the version of 12 December 2026",
    "Downloading the version of 12 December 2026",
  ]);
  const exact = `${repository}@${digestOf("20261212")}`;
  expect(system.commands).toEqual([`bootc switch --quiet ${exact}`]);
  expect(await updater().findUpdates(false)).toMatchObject({
    pausedAt: now.toISOString(),
  });
  system.restart();
  expect(system.state.booted.version).toBe("20261212");

  // The newer ones are known, and nothing brings them by itself.
  system.state.versions.push({ version: "20261224" });
  const paused = await updater().findUpdates(true);
  expect(paused).toMatchObject({
    ...{ pausedAt: now.toISOString(), available: { to: "20261224" } },
    versions: ["20261224", "20261222.1", "20261222"],
  });
  await expect(updater().download(paused.available!.id, step)).rejects.toThrow(
    "Resume updates first.",
  );

  await updater().resume(step);
  expect(system.commands.at(-1)).toBe(
    `bootc switch --quiet ${repository}:stable`,
  );
  const resumed = await updater().findUpdates(false);
  expect(resumed).not.toHaveProperty("pausedAt");
  expect(resumed).not.toHaveProperty("available");
  system.restart();
  expect(system.state.booted).toMatchObject({
    ...{ version: "20261224", image: `${repository}:stable` },
  });
});

test("a version that is gone, refused or too old for a pool changes nothing", async () => {
  const folder = join(root, "usr/share/zfs/compatibility.d");
  mkdirSync(folder, { recursive: true });
  writeFileSync(
    join(folder, "openzfs-2.3-linux"),
    "# Features\nasync_destroy\nblock_cloning\n",
  );
  const { system, updater, step } = machine(
    { ...first, zfs: "2.3.4-1" },
    { ...second, isUnsigned: true, zfs: "2.4.5-1" },
    third,
  );
  system.state.booted.version = third.version;
  for (const [version, problem] of [
    ["20261213", "This version isn't there anymore."],
    ["20261222", "doesn't have the signature"],
    ["20261222.1", "This machine already runs that version."],
    [
      "20261212",
      "The version of 12 December 2026 is too old for the pool vault",
    ],
  ] as const) {
    await expect(updater().switchTo(version, step)).rejects.toThrow(problem);
  }
  expect(await updater().findUpdates(true)).not.toHaveProperty("pausedAt");
  expect(system.state.staged).toBeUndefined();
});

test("going back to the version before pauses updates too", async () => {
  const { system, updater, step } = machine(first);
  system.state.versions.push(second);
  await updater().install(idOf(second.version), step);
  system.restart();

  await updater().goBack(idOf(first.version), step);
  // Whoever thinks again before the restart stays with what runs.
  await updater().resume(step);
  expect(await updater().restartNeededSince()).toBeUndefined();
  await updater().goBack(idOf(first.version), step);
  system.restart();
  const paused = await updater().findUpdates(true);
  expect(paused).toMatchObject({
    ...{ pausedAt: now.toISOString(), available: { to: "20261222" } },
  });
  await updater().resume(step);
  // It never left the place where updates come from, so nothing has to change.
  expect(await updater().restartNeededSince()).toBeUndefined();
  expect(await updater().findUpdates(false)).not.toHaveProperty("pausedAt");
});

test("a version that the machine went back from by itself is known", async () => {
  const { system, updater, step } = machine(first);
  system.state.versions.push(second);
  await updater().install(idOf(second.version), step);
  system.restart();
  // greenboot does this.
  system.state.isBackQueued = true;
  system.restart();
  mkdirSync(join(root, "var/lib/snakeden"), { recursive: true });
  const healthy = join(root, "var/lib/snakeden/healthy-versions");
  writeFileSync(healthy, `${digestOf(first.version)}\n`);
  expect((await updater().findUpdates(true)).available).toMatchObject({
    ...{ to: "20261222", failedBefore: true },
  });
  system.state.versions.push(third);
  expect((await updater().findUpdates(true)).available).not.toHaveProperty(
    "failedBefore",
  );
});

test("knows the names of versions and images", () => {
  const given = ["20261222", "20261212", "20261222.10", "20261222.2"];
  expect(given.toSorted(compareVersions)).toEqual([
    ...["20261222.10", "20261222.2", "20261222", "20261212"],
  ]);
  expect(["stable", "20261341", "2026122", "20261222.1"].filter(isDated)) //
    .toEqual(["20261222.1"]);
  for (const image of ["", ":stable", "@sha256:0a", ":stable@sha256:0a"]) {
    expect(repositoryOf(`localhost:5000/a/b${image}`)).toBe(
      "localhost:5000/a/b",
    );
  }
});

test("reads the states that a real machine was seen in", async () => {
  const at = async (name: string) => {
    const path = join(import.meta.dir, `fixtures/bootc/${name}.json`);
    const status = await Bun.file(path).text();
    const run: Run = async () => ({ code: 0, out: status, error: "" });
    const updater = bootcUpdater({ run, look: new LastLook(root), root });
    return {
      updates: await updater.findUpdates(false),
      needsRestart: (await updater.restartNeededSince()) !== undefined,
    };
  };
  mkdirSync(join(root, "proc/1"), { recursive: true });
  expect(await at("downloaded-only")).toMatchObject({
    ...{ updates: { available: { isDownloaded: true } }, needsRestart: false },
  });
  const restarted = await at("restarted-after-download-only");
  expect(restarted.needsRestart).toBe(false);
  expect(restarted.updates.available).not.toHaveProperty("isDownloaded");

  // Only a pause of SnakeDen counts as one, because nobody else knows where to go on.
  expect((await at("switched-to-digest")).updates).not.toHaveProperty(
    "pausedAt",
  );
  new LastLook(root).setPause({
    image: "10.0.2.2:5000/snakeden-os:stable",
    at: now.toISOString(),
  });
  expect((await at("switched-to-digest")).updates).toMatchObject({
    pausedAt: now.toISOString(),
  });
});
