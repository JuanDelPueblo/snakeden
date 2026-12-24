import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parse } from "yaml";
import { bootcUpdater } from "./bootc.ts";
import { LastLook } from "./last-look.ts";
import type { Run } from "./run.ts";

const recorded = (name: string) =>
  readFileSync(join(import.meta.dir, "fixtures/bootc", name), "utf8");
/** Those of the bootc project are YAML of the same content. */
const upstream = (name: string) => parse(recorded(`spec-${name}.yaml`));
const real = JSON.parse(recorded("booted.json"));

const first = real.status.booted;
/** An entry like the real one, with another image. */
const entry = (letter: string, version: string, more = {}) => ({
  ...first,
  ...more,
  image: {
    ...first.image,
    version,
    imageDigest: `sha256:${letter.repeat(64)}`,
  },
});
const second = entry("b", "10.3.20261222.0");
const host = (status: object, spec: object = real.spec) => ({
  ...real,
  spec,
  status: { ...real.status, ...status },
});
const realCheck = recorded("check-available.txt");
const newId = realCheck.match(/sha256:(\w+)/)![1]!;
/** The real answer, for another image. */
const available = (letter: string, version: string) =>
  realCheck
    .replace(newId, letter.repeat(64))
    .replace("10.3.20261222.0", version);
const noChanges = recorded("check-nothing.txt");

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "image-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** `next` is the status after the upgrade or the rollback. */
function machine({
  now,
  next = now,
  check = noChanges,
  error = "",
}: {
  now: unknown;
  next?: unknown;
  check?: string;
  error?: string;
}) {
  const commands: string[] = [];
  let status = now;
  const run: Run = async (command) => {
    const words = command.join(" ");
    if (words === "bootc status --json --format-version=1") {
      return { code: 0, out: JSON.stringify(status), error: "" };
    }
    if (words.startsWith("skopeo inspect")) {
      // Without another one, the registry has what runs.
      const Digest =
        /sha256:\w+/.exec(check)?.[0] ?? real.status.booted.image.imageDigest;
      const version = /Version: (.+)/.exec(check)?.[1];
      const Labels = { "org.opencontainers.image.version": version };
      const out = JSON.stringify({ Digest, Labels });
      return { code: 0, out, error: "" };
    }
    // Whoever has no list of versions can still update.
    if (command[0] === "skopeo") return { code: 1, out: "", error: "gone" };
    commands.push(words);
    if (error) return { code: 1, out: "", error };
    if (words !== "bootc upgrade --check") status = next;
    return { code: 0, out: check, error: "" };
  };
  const look = new LastLook(root);
  const steps: string[] = [];
  return {
    updater: bootcUpdater({ run, look, root, freeBytes: async () => 1e12 }),
    commands,
    steps,
    step: (title: string) => void steps.push(title),
  };
}

test("an update has the versions or the digests", async () => {
  const now = host({});
  const { updater } = machine({ now, check: realCheck });
  const { available: nothing, runs } = await updater.findUpdates(false);
  expect(nothing).toBeUndefined();
  expect(runs).toEqual({
    name: "10.3.20261215.0",
    builtAt: "2026-12-15T03:17:26.000Z",
  });
  const found = await updater.findUpdates(true);
  expect(found.available).toEqual({
    ...{ id: newId, since: expect.any(String) },
    from: "10.3.20261215.0",
    to: "10.3.20261222.0",
  });
  // Without asking again, also after a restart of the service.
  expect(await machine({ now }).updater.findUpdates(false)).toEqual(found);
  // It was withdrawn, but the status of bootc still has it.
  const gone = machine({ now: JSON.parse(recorded("update-available.json")) });
  expect((await gone.updater.findUpdates(true)).available).toBeUndefined();

  const same = machine({ now, check: available("b", "10.3.20261215.0") });
  expect((await same.updater.findUpdates(true)).available).toMatchObject({
    from: "48e5297b480d",
    to: "b".repeat(12),
  });
});

test("an update that something else on the machine found counts", async () => {
  const { updater } = machine({ now: upstream("booted-with-update") });
  expect((await updater.findUpdates(false)).available).toMatchObject({
    from: "stream9.20240807.0",
    to: "stream9.20240901.0",
  });
});

test("a prepared image isn't an update anymore but needs a restart", async () => {
  const now = JSON.parse(recorded("update-staged.json"));
  const at = new Date("2026-12-21T03:00:00Z");
  put("run/ostree/staged-deployment", at);
  const { updater } = machine({ now });
  expect((await updater.findUpdates(true)).available).toBeUndefined();
  expect(await updater.restartNeededSince()).toBe(at.toISOString());

  // The next restart doesn't use this one.
  const kept = machine({ now: upstream("staged-download-only") });
  rmSync(join(root, "updates.json"));
  expect((await kept.updater.findUpdates(false)).available).toBeDefined();
  expect(await kept.updater.restartNeededSince()).toBeUndefined();

  // bootc leaves this file when a change is taken back.
  put("run/reboot-required", at);
  const { updater: calm } = machine({ now: host({ rollback: second }) });
  expect(await calm.restartNeededSince()).toBeUndefined();
});

test("installs only what was seen, and never restarts", async () => {
  const now = JSON.parse(recorded("update-available.json"));
  const next = JSON.parse(recorded("update-staged.json"));
  const check = realCheck;
  const good = machine({ now, next, check });
  await good.updater.install(newId, good.step);
  expect(good.commands).toEqual([
    "bootc upgrade --check",
    "bootc upgrade --quiet",
  ]);
  expect(good.steps).toEqual([
    "Looking for updates",
    "Downloading the new version",
  ]);
  expect((await good.updater.findUpdates(false)).available).toBeUndefined();
  await expect(good.updater.install(newId, good.step)).rejects.toThrow(
    "This update isn't waiting anymore.",
  );

  const other = machine({ now, next, check: available("c", "3") });
  await expect(other.updater.install(newId, other.step)).rejects.toThrow(
    "Another update has come out. Look at it and try again.",
  );
  expect(other.commands).toEqual(["bootc upgrade --check"]);

  const newer = machine({
    now,
    next: host({ staged: entry("c", "3") }),
    check,
  });
  await expect(newer.updater.install(newId, newer.step)).rejects.toThrow(
    "A newer update than the one you saw came out",
  );
});

test.each([
  [
    'error: Upgrading: pinging container registry 10.0.2.2:5000: Get "https://10.0.2.2:5000/v2/": dial tcp 10.0.2.2:5000: connect: connection refused',
    "This machine can't reach the server with its updates. Check its internet connection, and try again.",
  ],
  [
    "error: Upgrading: Insufficient free space for image (available: 1 GB required: 2 GB)",
    "This machine doesn't have enough free space for the update. Free up some space, and try again.",
  ],
  [
    "error: something new",
    'Looking for updates failed. Run "sudo bootc upgrade" on this machine to see why. The answer was: something new',
  ],
])("a failed look says what to do: %s", async (error, problem) => {
  const { updater, step } = machine({ now: host({}), error });
  expect(await updater.findUpdates(true)).toMatchObject({ problem });
  await expect(updater.install("none", step)).rejects.toThrow(problem);
});

test("goes back once, even when it's asked twice", async () => {
  const now = host({ booted: second, rollback: first });
  const next = host({ booted: second, rollback: first, rollbackQueued: true });
  const { updater, commands, step } = machine({ now, next });
  const before = await updater.previous();
  expect(before).toEqual({
    id: first.image.imageDigest.slice("sha256:".length),
    name: "10.3.20261215.0",
  });
  await expect(updater.goBack("b".repeat(64), step)).rejects.toThrow(
    "The previous system is another one by now.",
  );
  await updater.goBack(before!.id, step);
  // Another "bootc rollback" would take the first one back.
  await updater.goBack(before!.id, step);
  expect(commands).toEqual(["bootc rollback"]);

  const at = new Date("2026-12-21T03:00:00Z");
  put("run/reboot-required", at);
  expect(await updater.restartNeededSince()).toBe(at.toISOString());
  expect(await updater.previous()).toBeUndefined();
});

test("a system that was changed by hand says so", async () => {
  const changed = host(
    { booted: { ...first, image: null, incompatible: true } },
    { image: null },
  );
  const { updater, step, commands } = machine({ now: changed });
  const { problem } = await updater.findUpdates(true);
  expect(problem).toContain('Run "sudo rpm-ostree reset" on it');
  await expect(updater.install("none", step)).rejects.toThrow(problem!);
  expect(commands).toEqual([]);
  // This one has never come from an image at all.
  const old = machine({ now: upstream("rfe-ostree-deployment") });
  expect((await old.updater.findUpdates(true)).problem).toBeString();
  expect(await old.updater.previous()).toBeUndefined();
});

function put(path: string, at: Date) {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, "");
  utimesSync(file, at, at);
}
