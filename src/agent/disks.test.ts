import { beforeEach, expect, mock, spyOn, test } from "bun:test";
import {
  createDisks,
  type SmartReply,
  translateBlocks,
  translateSmart,
} from "./disks.ts";
import { fixture } from "./fixtures/read.ts";
import type { Run } from "./run.ts";

beforeEach(() => {
  spyOn(console, "error").mockImplementation(() => {});
});

const smart = (name: string) =>
  JSON.parse(fixture(`smartctl/${name}`)) as SmartReply;
const facts = (name: string) => translateSmart(smart(name));

test("only whole disks that exist are listed, each with an id that stays", () => {
  const blocks = translateBlocks(
    JSON.parse(fixture("lsblk/by-hand/odd-devices.json")),
  );
  expect(blocks.map(({ name, kind }) => [name, kind])).toEqual([
    ["sda", "hdd"],
    ["sdc", "unknown"],
    ["sdd", "ssd"],
    ["sde", "ssd"],
    ["mmcblk0", "ssd"],
    ["nvme0n1", "ssd"],
  ]);
  expect(blocks[0]!.parts).toEqual(["dm-7", "dm-8"]);
  // Two disks that claim to be the same one are still two, and a stick without a number has its name.
  expect(new Set(blocks.map(({ id }) => id)).size).toBe(blocks.length);
  expect(blocks[1]!.id).toBe("name-sdc");
  for (const { id } of blocks) expect(id).toMatch(/^[A-Za-z0-9][\w-]{0,63}$/);

  const recorded = JSON.parse(fixture("lsblk/vm.out"));
  const before = translateBlocks(recorded);
  const renamed = structuredClone(recorded);
  renamed.blockdevices.reverse();
  for (const [i, one] of renamed.blockdevices.entries()) one.kname = `sdx${i}`;
  const after = translateBlocks(renamed);
  const idOf = (list: typeof before, serial: string) =>
    list.find((one) => one.serial === serial)!.id;
  expect(idOf(after, "SERIAL-0001")).toBe(idOf(before, "SERIAL-0001"));
});

test("a disk that is reachable over two cables is listed once", () => {
  const { blockdevices } = JSON.parse(
    fixture("lsblk/by-hand/odd-devices.json"),
  );
  const twice = [blockdevices[0], { ...blockdevices[0], kname: "sdz" }];
  expect(translateBlocks({ blockdevices: twice })).toHaveLength(1);
});

const soon = "The disk says that it will fail soon.";
const conditions: [string, string, string | undefined][] = [
  ["ata-hdd.out", "healthy", undefined],
  ["ata-ssd.out", "healthy", undefined],
  // It has replaced 304 sectors, and all is well since then.
  ["ata-reallocated.out", "healthy", undefined],
  ["ata-testing.out", "healthy", undefined],
  ["ata-broken.out", "failing", soon],
  // The disk says that it's fine.
  ["ata-failing-sectors.out", "failing", "1640 damaged sectors."],
  ["nvme.out", "healthy", undefined],
  [
    "nvme-backup-failed.out",
    "failing",
    "The disk can lose data when the power goes out.",
  ],
  [
    "by-hand/nvme-failing.json",
    "failing",
    "The disk can only be read now. Nothing can be saved on it.",
  ],
  ["by-hand/sas-failing.json", "failing", soon],
  ["sas.out", "healthy", undefined],
  ["sas-tested.out", "healthy", undefined],
  ["raid-controller.out", "unknown", undefined],
  ["vm-sata.out", "healthy", undefined],
  ["vm-virtio.out", "unknown", undefined],
  ["vm-usb.out", "unknown", undefined],
];
test.each(conditions)("%s is %s", (name, condition, problem) => {
  const found = facts(name);
  expect(found.condition).toBe(condition as "healthy");
  expect(found.problem).toBe(problem);
  if (condition === "unknown") expect(found.canTest).toBe(false);
});

test("a few damaged sectors, heat and strange numbers don't make a disk failing", () => {
  const withRaw = (id: number, value: number, failed = "") => {
    const reply = smart("ata-hdd.out");
    const row = reply.ata_smart_attributes!.table!.find(
      (one) => one.id === id,
    )!;
    row.raw = { value };
    row.when_failed = failed;
    return translateSmart(reply);
  };
  expect(withRaw(197, 4).condition).toBe("healthy");
  expect(withRaw(197, 5).problem).toBe("5 damaged sectors.");
  expect(withRaw(197, 0x0001_0000_0002).condition).toBe("healthy");
  expect(withRaw(194, 30, "now").condition).toBe("healthy");
  expect(withRaw(5, 30, "past").condition).toBe("healthy");
  expect(withRaw(5, 30, "now").problem).toBe(soon);

  const hot = smart("by-hand/nvme-failing.json");
  hot.nvme_smart_health_information_log!.critical_warning = 2;
  hot.nvme_self_test_log = undefined;
  expect(translateSmart(hot).condition).toBe("healthy");
});

test("the last test that came to an end decides, not one that was cancelled", () => {
  const reply = smart("ata-failing-sectors.out");
  for (const row of reply.ata_smart_attributes!.table!) row.raw = { value: 0 };
  const problem = "The last self-test found an error.";
  expect(translateSmart(reply).problem).toBe(problem);
  const { table } = reply.ata_smart_self_test_log!.standard!;
  table!.unshift({ type: { value: 1 }, status: { value: 25 } });
  expect(translateSmart(reply).problem).toBe(problem);
  // The one that has failed was a long one, and a short one looks at much less.
  table!.unshift({ type: { value: 1 }, status: { value: 0 } });
  expect(translateSmart(reply).problem).toBe(problem);
  table!.unshift({ type: { value: 2 }, status: { value: 0 } });
  expect(translateSmart(reply).condition).toBe("healthy");
  table!.unshift({ type: { value: 1 }, status: { value: 112 } });
  expect(translateSmart(reply).problem).toBe(problem);
});

test("temperatures and limits are taken only when they can be true", () => {
  expect(facts("sas.out")).toMatchObject({ temperatureC: 27, hottestC: 85 });
  expect(facts("by-hand/nvme-testing.json").hottestC).toBe(82);
  const raid = facts("raid-controller.out");
  expect(raid.temperatureC).toBeUndefined();
  expect(raid.hottestC).toBeUndefined();
});

test("self-tests are read from all kinds of disks", () => {
  expect(facts("ata-testing.out").selfTest).toEqual({
    length: "other",
    progress: 0.9,
  });
  expect(facts("by-hand/nvme-testing.json").selfTest).toEqual({
    length: "long",
    progress: 0.37,
  });
  expect(facts("by-hand/sas-failing.json").selfTest).toEqual({
    length: "long",
    progress: 0,
  });
  expect(facts("sas-tested.out").selfTest).toMatchObject({
    length: "long",
    passed: true,
  });
  // This disk has run for longer than the 16 bits for the hour of a test can say.
  expect(facts("ata-broken.out")).toMatchObject({
    hoursOn: 65592,
    selfTest: { length: "short", passed: true },
    testedHoursAgo: 14,
  });
  const nvme = facts("by-hand/nvme-failing.json");
  expect(nvme).toMatchObject({
    selfTest: { length: "long", passed: false },
    testedHoursAgo: 69000,
  });
});

/** A machine with one disk, whose answers a test can change. */
function oneDisk() {
  let time = Date.parse("2026-05-01T12:00:00Z");
  const state = { full: "vm-sata.out", start: "vm-test-started.out" };
  const smartctl = mock<(flags: string[]) => Promise<string> | string>(
    (flags) =>
      fixture(`smartctl/${flags.includes("-t") ? state.start : state.full}`),
  );
  const { blockdevices } = JSON.parse(
    fixture("lsblk/by-hand/odd-devices.json"),
  );
  const devices = { blockdevices: [blockdevices[0]] };
  const run: Run = async ([program, ...flags]) => ({
    code: 0,
    out: program === "lsblk" ? JSON.stringify(devices) : await smartctl(flags),
    error: "",
  });
  const disks = createDisks({ run, now: () => time, patienceMs: 50 });
  const blocks = translateBlocks(devices);
  return {
    state,
    smartctl,
    disks,
    id: blocks[0]!.id,
    devices,
    blocks,
    read: async () => (await disks.read(blocks))[0]!,
    pass: (minutes: number) => void (time += minutes * 60_000),
  };
}

test("a disk is asked rarely, and never woken", async () => {
  const { read, pass, smartctl } = oneDisk();
  const first = await read();
  expect(first).toMatchObject({ name: "sda", condition: "healthy" });
  pass(4);
  await read();
  expect(smartctl).toHaveBeenCalledTimes(1);
  pass(1);
  await read();
  pass(56);
  await read();
  const flags = smartctl.mock.calls.map(([one]) => one);
  expect(flags.map((one) => one.includes("-H"))).toEqual([true, false, true]);
  for (const one of flags) expect(one.join(" ")).toContain("-n standby");
});

test("a sleeping disk keeps what it said before", async () => {
  const { read, pass, state } = oneDisk();
  const awake = await read();
  state.full = "vm-asleep.out";
  pass(120);
  expect(await read()).toEqual(awake);
});

test("a disk that hangs or talks nonsense doesn't stop the report", async () => {
  const { read, pass, smartctl } = oneDisk();
  const before = await read();
  pass(120);
  smartctl.mockReturnValue(new Promise<string>(() => {}));
  expect(await read()).toEqual(before);
  pass(120);
  // Nobody asks again while the last question is still open.
  await read();
  expect(smartctl).toHaveBeenCalledTimes(2);

  const broken = oneDisk();
  broken.smartctl.mockReturnValue("Segmentation fault");
  expect(await broken.read()).toMatchObject({
    condition: "unknown",
    canTest: false,
  });
});

test("a failing disk that stops to answer is still failing", async () => {
  const { read, pass, state } = oneDisk();
  state.full = "ata-broken.out";
  const before = await read();
  state.full = "vm-scsi.out";
  pass(120);
  expect(await read()).toEqual({ ...before, temperatureC: undefined });
  state.full = "vm-sata.out";
  pass(5);
  expect((await read()).condition).toBe("healthy");
});

test("a failing disk that is gone stays until another one takes its place", async () => {
  const { read, disks, blocks, pass, state } = oneDisk();
  state.full = "ata-broken.out";
  const { id } = await read();
  const stick = { ...blocks[0]!, id: "stick", sizeBytes: 1e9 };
  for (const found of [[], [stick]]) {
    pass(60);
    expect((await disks.read(found)).at(-1)).toMatchObject({
      id,
      condition: "failing",
      problem: `${soon} The machine doesn't find it anymore.`,
      canTest: false,
    });
  }
  const another = { ...blocks[0]!, id: "another" };
  expect((await disks.read([another])).map((disk) => disk.id)).toEqual([
    "another",
  ]);
});

test("a healthy disk that was taken out is gone, and a failing one after a week", async () => {
  const healthy = oneDisk();
  await healthy.read();
  expect(await healthy.disks.read([])).toEqual([]);
  const failing = oneDisk();
  failing.state.full = "ata-broken.out";
  await failing.read();
  expect(await failing.disks.read([])).toHaveLength(1);
  failing.pass(7 * 24 * 60);
  expect(await failing.disks.read([])).toEqual([]);
});

test("the date of a test stays the same from one report to the next", async () => {
  const { read, pass, state } = oneDisk();
  state.full = "ata-broken.out";
  const first = await read();
  expect(first.selfTest?.at).toBe("2026-04-30T22:00:00.000Z");
  pass(90);
  expect((await read()).selfTest?.at).toBe(first.selfTest?.at);
});

test("a test starts on the disk that was reported, once", async () => {
  const { disks, id, read, state, smartctl } = oneDisk();
  await read();
  await disks.startTest(id, "long");
  expect(smartctl.mock.lastCall![0]).toEqual([
    "--json=c",
    "-t",
    "long",
    "/dev/sda",
  ]);
  state.full = "ata-testing.out";
  expect((await read()).selfTest).toMatchObject({
    length: "long",
    progress: 0.9,
  });
  await expect(disks.startTest(id, "short")).rejects.toThrow(
    "This disk is already testing itself.",
  );
});

test("a test is refused with a reason", async () => {
  const { disks, id, read, state, devices } = oneDisk();
  await expect(disks.startTest("disk-0", "short")).rejects.toThrow(
    "This disk isn't in the machine anymore.",
  );
  await read();
  state.start = "vm-test-refused.out";
  await expect(disks.startTest(id, "short")).rejects.toThrow(
    "The disk didn't start the test. Try again later.",
  );
  state.full = "vm-usb.out";
  await expect(disks.startTest(id, "short")).rejects.toThrow(
    "This disk can't test itself.",
  );
  // Another disk has the name now.
  devices.blockdevices[0].serial = "SERIAL-9999";
  await expect(disks.startTest(id, "short")).rejects.toThrow(
    "This disk isn't in the machine anymore.",
  );
});
