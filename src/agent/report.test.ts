import { beforeEach, expect, spyOn, test } from "bun:test";
import { fixture, fixturesOf, followLinks } from "./fixtures/read.ts";
import { largestMessage, parseReport } from "./protocol.ts";
import {
  createReporter,
  fit,
  type MachineReport,
  type ReporterOptions,
} from "./report.ts";
import type { Run } from "./run.ts";
import type { SystemUpdater } from "./system.ts";

beforeEach(() => {
  spyOn(console, "error").mockImplementation(() => {});
});

const unused = {
  triedAt: () => undefined,
  lostDownload: async () => undefined,
  download: async () => {},
  switchTo: async () => {},
  resume: async () => {},
};
const updater: SystemUpdater = {
  findUpdates: async () => ({
    available: { id: "image-3", from: "Version 2", to: "Version 3" },
  }),
  install: async () => {},
  restartNeededSince: async () => "2026-05-01T08:00:00.000Z",
  previous: async () => ({ id: "image-1", name: "Version 1" }),
  goBack: async () => {},
  ...unused,
};
const files: Record<string, string> = {
  "/proc/sys/kernel/random/boot_id": "0f0e0d0c-1111-2222-3333-444455556666\n",
  "/proc/uptime": "3600.52 1234.00\n",
  "/etc/os-release":
    'NAME="AlmaLinux"\nPRETTY_NAME="AlmaLinux 10.3 (Heliotrope Lion)"\nID=almalinux\n',
};
type Answers = Record<string, string | Promise<string>>;
const recorded: Answers = {
  lsblk: fixture("lsblk/vm.out"),
  smartctl: fixture("smartctl/vm-sata.out"),
  zpool: fixture("zfs/status-tank.out"),
  zfs: fixture("zfs/list-tank.out"),
  stat: "4096 2038647 1805293 1696340\n",
};
function reporter(answers: Answers = {}, options: ReporterOptions = {}) {
  const all = { ...recorded, ...answers };
  const run: Run = async ([program = ""]) => {
    if (all[program] === "missing") {
      throw Object.assign(new Error(program), { code: "ENOENT" });
    }
    const late = Bun.sleep(5).then(() => Promise.reject(new Error("late")));
    return {
      code: 0,
      out: await Promise.race([all[program]!, late]),
      error: "",
    };
  };
  return createReporter(updater, {
    run,
    now: () => Date.parse("2026-05-01T12:00:00.250Z"),
    readText: async (path) => files[path]!,
    readMounts: async () => fixture("findmnt/vm.mountinfo"),
    listDevices: async () => [],
    readLimit: async () => undefined,
    resolve: followLinks("zfs/links.out"),
    readMemory: async () => 2,
    ...options,
  });
}
const accept = (report: MachineReport) =>
  parseReport({ ...report, agentVersion: 1, architecture: "x64", jobs: [] });

test("a report has everything that the den shows", async () => {
  const report = await reporter().read({ findUpdates: false });
  expect(accept(report)).toMatchObject(report);
  expect(report).toMatchObject({
    now: "2026-05-01T12:00:00.250Z",
    bootId: "0f0e0d0c-1111-2222-3333-444455556666",
    startedAt: "2026-05-01T11:00:00.000Z",
    system: "AlmaLinux 10.3 (Heliotrope Lion)",
    updates: { available: { id: "image-3" } },
    restartNeededSince: "2026-05-01T08:00:00.000Z",
    previous: { id: "image-1" },
    memoryErrors: 2,
  });
  expect(report.disks).toHaveLength(18);
  expect(report.pools.map(({ name }) => name)).toEqual(["tank"]);
  expect(report.pools[0]?.mountPath).toBe("/tank");
  expect(
    accept(report).fileSystems.find((fs) => fs.path === "/"),
  ).toMatchObject({
    fsType: "ext4",
    device: "vda",
    diskIds: [report.disks.find((disk) => disk.name === "vda")!.id],
  });
  // The pool that is reported isn't there a second time.
  expect(report.fileSystems.map(({ path }) => path)).not.toContain("/tank");
});

const forever = new Promise<string>(() => {});
test.each(["lsblk", "smartctl", "zpool", "zfs", "stat"])(
  "the rest is reported when %s is missing, hangs or talks nonsense",
  async (program) => {
    for (const answer of ["missing", "", "null", "[[]]", "%&/(", forever]) {
      const report = await reporter(
        { [program]: answer },
        { patienceMs: 10 },
      ).read({ findUpdates: false });
      accept(report);
      expect(report.updates?.available?.id).toBe("image-3");
      if (program !== "lsblk") expect(report.disks).toHaveLength(18);
      if (program !== "zpool") expect(report.pools).toHaveLength(1);
      if (program !== "stat") expect(report.fileSystems).not.toHaveLength(0);
    }
  },
);

test("an updater that fails doesn't take the report with it", async () => {
  const broken = createReporter(
    {
      findUpdates: () => Promise.reject(new Error("no")),
      install: async () => {},
      restartNeededSince: () => new Promise(() => {}),
      previous: () => {
        throw new Error("no");
      },
      goBack: async () => {},
      ...unused,
    },
    {
      patienceMs: 10,
      run: async () => ({ code: 0, out: "", error: "" }),
      readText: async (path) => files[path]!,
      readMounts: async () => "",
    },
  );
  const report = await broken.read({ findUpdates: true });
  expect(accept(report).updates).toBeUndefined();
});

test("the disks stay when lsblk fails once", async () => {
  const answers: Answers = {};
  const run: Run = async ([program = ""]) => ({
    code: 0,
    out: String(answers[program] ?? recorded[program]),
    error: "",
  });
  const machine = createReporter(updater, {
    run,
    readText: async (path) => files[path]!,
    readMounts: async () => "29 1 254:0 / / rw - ext4 /dev/vda rw",
    resolve: followLinks("zfs/links.out"),
  });
  const before = await machine.read({ findUpdates: false });
  expect(before.fileSystems[0]?.diskIds).toHaveLength(1);
  for (const answer of ["", "null", "{}"]) {
    answers.lsblk = answer;
    const after = await machine.read({ findUpdates: false });
    expect(after.disks).toEqual(before.disks);
    expect(after.fileSystems[0]?.diskIds).toBeUndefined();
  }
});

test("every recorded answer makes a report that the den takes", async () => {
  for (const [program, folder] of [
    ["smartctl", "smartctl"],
    ["lsblk", "lsblk"],
    ["zpool", "zfs"],
  ] as const) {
    for (const file of fixturesOf(folder)) {
      const report = await reporter({ [program]: fixture(file) }).read({
        findUpdates: false,
      });
      accept(report);
      if (program !== "lsblk") expect(report.disks).toHaveLength(18);
    }
  }
  for (const file of fixturesOf("findmnt")) {
    const readMounts = async () => fixture(file);
    accept(await reporter({}, { readMounts }).read({ findUpdates: false }));
  }
});

/** Always the same numbers, so that a failure can be repeated. */
function numbers(seed: number) {
  return () => {
    seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
    return seed / 2_147_483_648;
  };
}
const absurd = [
  null,
  -1,
  0,
  1.5,
  1e308,
  2 ** 64,
  "",
  "x".repeat(5000),
  "\u202e\u0000\ud800",
  "../../etc",
  [],
  {},
  true,
  [null],
  "NaN",
];
function spoil(value: unknown, random: () => number): unknown {
  if (random() < 0.03) return absurd[Math.floor(random() * absurd.length)];
  if (Array.isArray(value)) return value.map((one) => spoil(one, random));
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, one]) => [key, spoil(one, random)]),
  );
}

test("absurd answers never make a report that the den refuses", async () => {
  const smart = fixturesOf("smartctl");
  const status = fixturesOf("zfs").filter((file) => file.includes("status-"));
  for (let seed = 1; seed <= 150; seed++) {
    const random = numbers(seed);
    const spoiled = (file: string) =>
      JSON.stringify(spoil(JSON.parse(fixture(file)), random));
    const report = await reporter({
      lsblk: spoiled("lsblk/vm-volumes.out"),
      smartctl: spoiled(smart[seed % smart.length]!),
      zpool: spoiled(status[seed % status.length]!),
      zfs: spoiled("zfs/list-tank.out"),
      stat: String(absurd[seed % absurd.length]),
    }).read({ findUpdates: false });
    accept(report);
  }
});

test("a huge machine still fits into one message", () => {
  const long = "ä".repeat(400);
  const report = fit({
    now: "2026-05-01T12:00:00.000Z",
    bootId: files["/proc/sys/kernel/random/boot_id"]!.trim(),
    startedAt: "2026-05-01T11:00:00.000Z",
    system: long,
    disks: Array.from({ length: 300 }, (_, i) => ({
      id: `disk-${i}`,
      name: `sd${i}`,
      sizeBytes: 1.5,
      kind: "hdd" as const,
      condition: "failing" as const,
      problem: long,
    })),
    fileSystems: Array.from({ length: 200 }, (_, i) => ({
      path: `/volumes/${i}`,
      fsType: "xfs",
      usage: { usedBytes: 1, totalBytes: 2 },
      diskIds: Array.from({ length: 200 }, (_, disk) => `disk-${disk}`),
    })),
    pools: Array.from({ length: 60 }, (_, i) => ({
      name: `${i}${long}`,
      condition: "healthy" as const,
      usage: { usedBytes: 1, totalBytes: 2 },
      toleratesFailures: 1,
      disks: [],
      contents: Array.from({ length: 500 }, () => ({ label: long, bytes: 1 })),
    })),
  });
  expect(accept(report).disks).toHaveLength(200);
  expect(report.fileSystems).toHaveLength(200);
  expect(report.pools).toHaveLength(50);
  expect(JSON.stringify(report).length).toBeLessThan(largestMessage);
});
