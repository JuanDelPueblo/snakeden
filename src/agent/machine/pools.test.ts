import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Run } from "../run.ts";
import { Memory } from "./memory.ts";
import { keyPath, startScrubs } from "./pools.ts";
import { TestMachine } from "./test-machine.ts";

let machine: TestMachine;
beforeEach(() => {
  machine = new TestMachine();
  machine.toml = 'pools = ["tank"]';
});
afterEach(() => machine.remove());

const look = async () => {
  const { changes, problems } = await machine.settings().look();
  return [...changes.map(({ title }) => title), ...problems.map((p) => p.text)];
};
/** Answers one command itself. */
const answering =
  (start: string, out: string): Run =>
  async (command, options) =>
    command.join(" ").startsWith(start)
      ? { code: 0, out, error: "" }
      : await machine.run(command, options);

// As cmd/zpool/zpool_main.c writes it.
const importable = (state: string, status = "") => `   pool: tank
     id: 12031975355549457679
  state: ${state}
${status} action: The pool can be imported using its name or numeric identifier.
 config:

	tank        ${state}
	  sda       ${state}
`;

test.each([
  ["", "The pool tank is missing. Check that its disks are connected."],
  [
    importable("ONLINE"),
    'The pool tank isn\'t open. Run "zpool import -R /mnt -o cachefile=/etc/zfs/zpool.cache tank" on the machine.',
  ],
  [
    importable(
      "ONLINE",
      "status: The pool was last accessed by another system.\n",
    ),
    'The pool tank was last used by another system. When that one is off, run "zpool import -f -R /mnt -o cachefile=/etc/zfs/zpool.cache tank" on the machine.',
  ],
  [
    importable("UNAVAIL"),
    "The pool tank can't be opened, because disks are missing. Check that they are connected.",
  ],
])("says what to do about a pool that isn't open", async (out, text) => {
  const run = answering("zpool import", out);
  const { problems, changes } = await machine.settings({ run }).look();
  expect(problems).toEqual([{ topic: "pools", text }]);
  expect(changes).toEqual([]);
});

test("a pool from an older system keeps its features and opens at every start", async () => {
  machine.addPool("tank");
  const pool = machine.pools.get("tank")!;
  pool.set("compatibility", "off").set("cachefile", "none");
  const settings = machine.settings();
  await settings.apply((await settings.look()).id);
  expect(pool.get("compatibility")).toBe("openzfs-2.3-linux");
  expect(pool.get("cachefile")).toBe("/etc/zfs/zpool.cache");
  // Its owner has decided to stay.
  pool.set("compatibility", "off");
  pool.set("feature@block_cloning_endian", "enabled");
  expect(await look()).toEqual([]);
});

test("a dataset is unlocked at the start, with a key that nobody else can read", async () => {
  machine.addPool("tank", {
    "tank/private": {
      isLocked: true,
      isMounted: false,
      keyOf: "tank/private",
    },
    "tank/private/letters": {
      isLocked: true,
      isMounted: false,
      keyOf: "tank/private",
    },
  });
  const path = keyPath("tank/private", machine.paths);
  expect((await look())[0]).toBe(
    `The dataset tank/private is locked. Put its key into ${path} on the machine, readable only for root.`,
  );
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "0".repeat(64));
  chmodSync(path, 0o644);
  expect((await look())[0]).toContain("Others can read its key");
  chmodSync(path, 0o600);

  const settings = machine.settings();
  await settings.apply((await settings.look()).id);
  expect(await look()).toEqual([]);
  machine.reboot();
  machine.calls = [];
  expect((await machine.settings().recover()).done).toEqual([
    "Unlock the dataset tank/private",
  ]);
  expect(machine.calls).toEqual([
    "zfs load-key -L file:///data/keys/tank/private.key tank/private",
    "zfs mount tank/private",
    "zfs mount tank/private/letters",
  ]);
});

const at = (time: string) => new Date(`2026-03-10T${time}`);
const daysBefore = (days: number) =>
  Math.floor(at("02:00:00").getTime() / 1000) - days * 86_400;
const scrub = (days: number, state = "FINISHED") => ({
  function: "SCRUB",
  state,
  end_time: daysBefore(days),
});

test.each([
  ["a month ago, at night", scrub(31), "02:00:00", true],
  ["a month ago, by day", scrub(31), "14:00:00", false],
  ["long ago, by day", scrub(41), "14:00:00", true],
  ["last week", scrub(7), "02:00:00", false],
  ["never", undefined, "02:00:00", true],
  ["never, by day", undefined, "14:00:00", false],
  ["one runs", scrub(40, "SCANNING"), "02:00:00", false],
  ["stopped", scrub(1, "CANCELED"), "02:00:00", true],
])("a pool was checked %s", async (_, scan, time, starts) => {
  machine.addPool("tank");
  const pools = { tank: { state: "ONLINE", scan_stats: scan } };
  const run = answering("zpool status", JSON.stringify({ pools }));
  const memory = new Memory(machine.paths.data);
  await startScrubs({ pools: ["tank"] }, run, memory, at(time));
  expect(machine.scrubbed).toEqual(starts ? ["tank"] : []);
  // Not again the next night, when somebody has stopped it.
  const nextNight = new Date(at(time).getTime() + 86_400_000);
  if (starts) await startScrubs({ pools: ["tank"] }, run, memory, nextNight);
  expect(machine.scrubbed).toEqual(starts ? ["tank"] : []);
});

test("a check in the future doesn't count", async () => {
  machine.addPool("tank");
  const pools = { tank: { state: "ONLINE", scan_stats: scrub(-3650) } };
  const run = answering("zpool status", JSON.stringify({ pools }));
  const memory = new Memory(machine.paths.data);
  memory.finishTask("scrub tank", new Date("2036-01-01T00:00:00Z"));
  await startScrubs({ pools: ["tank"] }, run, memory, at("02:00:00"));
  expect(machine.scrubbed).toEqual(["tank"]);
});

const locked = { isLocked: true, isMounted: false };

test.each(["fails", "is interrupted"])(
  "a dataset is mounted later when that %s",
  async (what) => {
    machine.addPool("tank", {
      "tank/private": { ...locked, keyOf: "tank/private" },
      "tank/private/a": { ...locked, keyOf: "tank/private" },
    });
    const path = keyPath("tank/private", machine.paths);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "0".repeat(64), { mode: 0o600 });
    const settings = machine.settings();
    const { id } = await settings.look();
    if (what === "fails") {
      machine.broken.set("zfs mount", "cannot mount: busy");
      expect((await settings.apply(id)).failed).toHaveLength(1);
      machine.broken.clear();
    } else {
      const death = machine.killAtChange(0, "after");
      void settings.apply(id);
      await death;
      expect(machine.calls[0]).toContain("zfs load-key");
      machine.reviveAfterKill();
    }
    expect((await machine.settings().recover()).done).toEqual([
      "Mount the dataset tank/private",
      "Mount the dataset tank/private/a",
    ]);
    expect(await look()).toEqual([]);
  },
);

test("what waits for a person or is below a locked dataset isn't mounted", async () => {
  machine.addPool("tank", {
    "tank/old": { isMounted: false, canMount: "noauto" },
    "tank/private": { ...locked, keyOf: "tank/private" },
    "tank/private/open": { isMounted: false },
  });
  const found = await look();
  expect(found).toHaveLength(1);
  expect(found[0]).toContain("The dataset tank/private is locked.");
});
