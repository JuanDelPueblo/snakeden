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
import { type DebianOptions, debianUpdater } from "./debian.ts";
import { LastLook } from "./last-look.ts";
import { parseReport } from "./protocol.ts";
import type { Run } from "./run.ts";

const recorded = (name: string) =>
  readFileSync(join(import.meta.dir, "fixtures/apt", name), "utf8");
const ok = (out = "") => ({ code: 0, out, error: "" });
const failed = (error: string, out = "", code = 100) => ({ code, out, error });
const nothingWaits = ok(
  "0 upgraded, 0 newly installed, 0 to remove and 0 not upgraded.\n",
);
const waitingNow = ok(recorded("waiting.out"));

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "updates-"));
  for (const folder of ["boot", "usr", "var/cache/apt/archives"]) {
    mkdirSync(join(root, folder), { recursive: true });
  }
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

type Answer = Awaited<ReturnType<Run>>;
type Kind =
  "update" | "list" | "sizes" | "download" | "install" | "configure" | "clean";
function kindOf(command: string[]): Kind {
  const has = (word: string) => command.includes(word);
  if (command[0] === "dpkg" && has("--configure")) return "configure";
  if (has("update")) return "update";
  if (has("clean")) return "clean";
  if (has("--simulate")) return "list";
  if (has("--assume-no")) return "sizes";
  return has("--download-only") ? "download" : "install";
}

/** A machine whose apt gives these answers. The last one of each list stays. */
function machine(
  answers: Partial<Record<Kind, Answer[]>>,
  options: DebianOptions = {},
) {
  const commands: string[][] = [];
  const all: Record<Kind, Answer[]> = {
    update: [ok()],
    list: [waitingNow],
    sizes: [failed("", recorded("sizes.out"), 1)],
    download: [ok()],
    install: [ok()],
    configure: [ok()],
    clean: [ok()],
    ...answers,
  };
  const left = structuredClone(all);
  const updater = debianUpdater({
    root,
    look: new LastLook(join(root, "updates.json")),
    freeBytes: () => 1e12,
    timing: { lookWaitMs: 5, installWaitMs: 200, pollMs: 1 },
    async run(command) {
      commands.push(command);
      const its = left[kindOf(command)];
      return its.length > 1 ? its.shift()! : its[0]!;
    },
    ...options,
  });
  const steps: string[] = [];
  return {
    updater,
    commands,
    steps,
    kinds: () => commands.map(kindOf),
    install: (seen: string) =>
      updater.install(seen, (title) => void steps.push(title)),
  };
}

/** Through the same check as every report. */
function check(updates: unknown) {
  const now = "2026-12-22T18:00:00Z";
  return parseReport({
    now,
    bootId: "0b0e1f7c-3c1a-4d0e-9f53-5a3a3c1d2e4f",
    startedAt: now,
    helperVersion: 1,
    architecture: "x64",
    system: "Debian GNU/Linux 13 (trixie)",
    systemKind: "packages",
    disks: [],
    fileSystems: [],
    pools: [],
    jobs: [],
    updates,
  }).updates!;
}

test("lists what waits on a real Debian 13, those for security first", async () => {
  const { updater } = machine({});
  const found = check(await updater.findUpdates(false));
  expect(found).toMatchObject({ count: 82, securityCount: 40 });
  expect(found.items.findIndex((item) => !item.security)).toBe(40);
  expect(found.items[0]).toEqual({
    name: "apt",
    from: "3.0.3",
    to: "3.0.4",
    security: true,
  });
  // A new kernel is a package of its own.
  expect(found.items).toContainEqual({
    name: "linux-image-6.12.122+deb13-amd64",
    to: "6.12.122-1",
    security: true,
  });
  expect(found.items).toContainEqual({
    name: "base-files",
    from: "13.8",
    to: "13.8+deb13u8",
  });
});

test("packages that somebody holds aren't counted", async () => {
  const { updater } = machine({ list: [ok(recorded("waiting-held.out"))] });
  const { count, items } = await updater.findUpdates(false);
  expect(count).toBe(72);
  expect(items.map(({ name }) => name)).not.toContain("systemd");
});

test("the id names the packages and versions, in any order", async () => {
  const idOf = async (out: string) =>
    (await machine({ list: [ok(out)] }).updater.findUpdates(false)).id;
  const out = recorded("waiting.out");
  const id = await idOf(out);
  expect(await idOf(out.split("\n").reverse().join("\n"))).toBe(id);
  expect(await idOf(out.replace("(3.0.4 ", "(3.0.5 "))).not.toBe(id);
  expect(await idOf(out.replace(/^Inst apt .*$/m, ""))).not.toBe(id);
});

test("absurd lists still fit into a report", async () => {
  const long = "9".repeat(5000);
  const lines = Array.from(
    { length: 5000 },
    (_, i) => `Inst p${i}-${long} [${long}] (${long} Debian:13 [amd64]) []`,
  );
  const odd = ["Inst", "Inst alone", "Inst x (", "Inst \u{1f600} [] ()"];
  const { updater } = machine({ list: [ok([...lines, ...odd].join("\n"))] });
  const found = check(await updater.findUpdates(false));
  expect(found.count).toBe(5003);
  expect(found.items).toHaveLength(200);
});

test("a failed look is remembered, and the last good one too", async () => {
  await machine({}).updater.findUpdates(true);
  const offline = failed(
    recorded("update-offline.err"),
    recorded("update-offline.out"),
  );
  const first = await machine({ update: [offline] }).updater.findUpdates(true);
  const problem =
    "This machine can't reach the servers with its updates. Check its internet connection, and try again.";
  expect(first).toMatchObject({ count: 82, problem });

  // Another process, after a restart.
  const { updater } = machine({});
  const later = check(await updater.findUpdates(false));
  expect(later.problem).toBe(problem);
  expect(Date.now() - Date.parse(later.checkedAt!)).toBeWithin(0, 5000);
  expect((await updater.findUpdates(true)).problem).toBeUndefined();
});

test.each([
  [
    "a source that is gone",
    recorded("update-dead-source.err"),
    recorded("update-dead-source.out"),
    "The updates from nothing.example.com can't be checked. Try again later. If that doesn't help, correct this source on the machine.",
  ],
  [
    "a wrong release",
    recorded("update-no-release.err"),
    recorded("update-no-release.out"),
    "The updates from https://deb.debian.org/debian trixiee can't be checked. Try again later. If that doesn't help, correct this source on the machine.",
  ],
  [
    "a file with a mistake",
    recorded("update-malformed.err"),
    "",
    "The file /etc/apt/sources.list.d/x.list on this machine has a mistake. Correct it, and try again.",
  ],
  [
    "a full disk",
    "E: Write error - write (28: No space left on device)",
    "",
    "The disk of this machine is full. Free up some space, and try again.",
  ],
  [
    "another program",
    recorded("update-locked.err"),
    "",
    "Another program is busy with updates on this machine. Try again when it's done.",
  ],
])("says what to do about %s", async (_, error, out, problem) => {
  const { updater } = machine({ update: [failed(error, out)] });
  expect((await updater.findUpdates(true)).problem).toBe(problem);
});

test("a list that can't be made is a problem and not an error", async () => {
  const broken = failed(recorded("waiting-malformed.err"));
  const { updater } = machine({ list: [broken] });
  expect(check(await updater.findUpdates(false))).toMatchObject({
    count: 0,
    problem:
      "The file /etc/apt/sources.list.d/x.list on this machine has a mistake. Correct it, and try again.",
  });
});

const seenNow = async () => (await machine({}).updater.findUpdates(false)).id;

test("installs exactly what was seen, and never removes a package", async () => {
  const { install, steps, kinds, commands } = machine({
    list: [waitingNow, waitingNow, nothingWaits],
  });
  await install(await seenNow());
  expect(steps).toEqual([
    "Looking for updates",
    "Downloading 82 updates",
    "Installing 82 updates",
  ]);
  expect(kinds()).toEqual([
    "configure",
    "update",
    "list",
    "sizes",
    "download",
    "list",
    "install",
    "list",
    "clean",
  ]);
  const plans = commands
    .filter((command) => command.includes("upgrade"))
    .map((command) => command.slice(command.indexOf("--fix-broken")).join(" "));
  expect(new Set(plans)).toEqual(
    new Set([
      "--fix-broken --with-new-pkgs --no-remove -o APT::Get::AutomaticRemove=false upgrade",
    ]),
  );
});

test.each([
  ["before", [ok("Inst other (1 Debian:13 [all])")], "download"],
  ["during", [waitingNow, ok("Inst other (1 Debian:13 [all])")], "install"],
] as const)(
  "installs nothing when other updates came %s the download",
  async (_, list, never) => {
    const { install, kinds } = machine({ list: [...list] });
    await expect(install(await seenNow())).rejects.toThrow(
      /^There are other updates by now\. Look at them and try again\.$/,
    );
    expect(kinds()).not.toContain(never);
  },
);

test("waits for another program and says so once", async () => {
  const { install, steps } = machine({
    configure: [
      failed(recorded("configure-locked.err"), "", 2),
      failed(recorded("configure-locked.err"), "", 2),
      ok(),
    ],
    download: [failed(recorded("download-locked.err")), ok()],
    install: [failed(recorded("install-locked.err")), ok()],
    list: [waitingNow, waitingNow, nothingWaits],
  });
  await install(await seenNow());
  const wait = "Waiting for another program to finish";
  expect(steps).toEqual([
    "Looking for updates",
    wait,
    "Downloading 82 updates",
    wait,
    "Installing 82 updates",
    wait,
  ]);
});

test("gives up on a program that never ends", async () => {
  const { install } = machine({
    install: [failed(recorded("install-locked.err"))],
  });
  await expect(install(await seenNow())).rejects.toThrow(
    "Another program is busy with updates on this machine. Try again when it's done.",
  );
});

test("a source that is gone doesn't keep the other updates away", async () => {
  const { install, kinds } = machine({
    update: [failed(recorded("update-dead-source.err"))],
    list: [waitingNow, waitingNow, nothingWaits],
  });
  await install(await seenNow());
  expect(kinds()).toContain("install");
});

test("checks the free space before it downloads", async () => {
  // 165 MB to download, 116 MB more afterwards, 150 MB for a kernel, and 100 MB to spare.
  const { install, kinds } = machine({}, { freeBytes: () => 500e6 });
  await expect(install(await seenNow())).rejects.toThrow(
    "This machine doesn't have enough free space for the updates. Free up 31 MB, and try again.",
  );
  expect(kinds()).not.toContain("download");
  const full = machine({
    download: [failed(recorded("download-full.err"))],
  });
  await expect(full.install(await seenNow())).rejects.toThrow(
    "The disk of this machine is full.",
  );
});

test("names what is still left, and the package that failed", async () => {
  const one = ok("Inst apt [3.0.3] (3.0.4 Debian:13.8/stable [amd64])");
  await expect(
    machine({ list: [waitingNow, waitingNow, one] }).install(await seenNow()),
  ).rejects.toThrow("1 of 82 updates didn't get installed, for example apt.");

  const output =
    "Setting up quiet (3) ...\r\nErrors were encountered while processing:\r\n quiet\r\n";
  const error = "E: Sub-process /usr/bin/dpkg returned an error code (1)\n";
  await expect(
    machine({ install: [failed(error, output)] }).install(await seenNow()),
  ).rejects.toThrow(
    'quiet couldn\'t be installed. Run "sudo dpkg --configure -a" on this machine to see why.',
  );
});

const startedAt = Date.parse("2026-12-20T08:00:00Z");
function put(path: string, content: string, at?: string) {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
  if (at) utimesSync(file, new Date(at), new Date(at));
}
/** Runs a kernel, and has those of `kernels.out`. */
function kernels(release: string, version: string, arrived: string) {
  const compiler =
    "(debian-kernel@lists.debian.org) (x86_64-linux-gnu-gcc-14 (Debian 14.2.0-19) 14.2.0, GNU ld (GNU Binutils for Debian) 2.44)";
  put("proc/sys/kernel/osrelease", `${release}\n`);
  put(
    "proc/version",
    `Linux version ${release} ${compiler} #1 SMP PREEMPT_DYNAMIC ${version}\n`,
  );
  put("proc/stat", `cpu 1 2 3\nbtime ${startedAt / 1000}\n`);
  for (const [name, at] of [
    ["6.12.38+deb13-amd64", "2026-08-01T00:00:00Z"],
    ["6.12.122+deb13-amd64", arrived],
  ]) {
    put(`boot/vmlinuz-${name}`, "");
    put(`var/lib/dpkg/info/linux-image-${name}.list`, "", at);
  }
  return debianUpdater({
    root,
    async run([program, , first, , second]) {
      if (program === "dpkg-query") return ok(recorded("kernels.out"));
      const parts = (version = "") => version.split(/\D+/).map(Number);
      const [a, b] = [parts(first), parts(second)];
      const at = a.findIndex((part, i) => part !== b[i]);
      return at >= 0 && a[at]! > (b[at] ?? 0) ? ok() : failed("", "", 1);
    },
  });
}

test("a newer kernel asks for a restart, since the moment when it came", async () => {
  const since = "2026-12-21T03:00:00.000Z";
  const running = "Debian 6.12.38-1 (2025-07-16)";
  const updater = kernels("6.12.38+deb13-amd64", running, since);
  expect(await updater.restartNeededSince()).toBe(since);
  put("run/reboot-required", "", "2026-12-21T02:00:00Z");
  expect(await updater.restartNeededSince()).toBe("2026-12-21T02:00:00.000Z");
  rmSync(join(root, "run/reboot-required"));
  rmSync(join(root, "boot/vmlinuz-6.12.122+deb13-amd64"));
  expect(await updater.restartNeededSince()).toBeUndefined();
});

test.each([
  ["6.12.122+deb13-amd64", "Debian 6.12.122-1 (2026-12-10)", "2026-12-21"],
  ["6.12.38+deb13-cloud-amd64", "Debian 6.12.38-1 (2025-07-16)", "2026-12-21"],
  ["6.18.1-custom", "Sat Dec 19 10:00:00 UTC 2026", "2026-12-21"],
  // Somebody started the older one on purpose.
  ["6.12.38+deb13-amd64", "Debian 6.12.38-1 (2025-07-16)", "2026-12-01"],
])("%s, built as %s, needs no restart", async (release, version, arrived) => {
  const updater = kernels(release, version, `${arrived}T00:00:00Z`);
  expect(await updater.restartNeededSince()).toBeUndefined();
});
