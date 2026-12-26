import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { changeBackupSelection } from "../../config/change-backup.ts";
import { buildSelection } from "./selection.ts";
import { read } from "../../config/change-machine.ts";
import { changeVmDisk } from "../../config/vm-recovery.ts";
import { asker } from "../../core/asker.ts";
import { contentId } from "../../core/content-id.ts";
import { startDen } from "../../core/den.ts";
import { Problem } from "../../core/drivers.ts";
import { MachineSettings } from "../../core/machine-settings.ts";
import { openTestDatabase } from "../../core/test-database.ts";
import type { Operation } from "../../core/types.ts";
import { sampleHomelab } from "../../drivers/sample/index.ts";
import { home } from "../../drivers/sample/homelab.ts";
import { type VmRecovery, vmCopyApi } from "./vm-copy-api.ts";

const vmId = `${home}/home-assistant`;
const originalDisk = "fast/vms/home-assistant";
const originalBackup = "tank/vms";
const stale =
  "The VM or its backups changed. Reload the page and choose a copy again.";

let stop: AbortController;
let den: ReturnType<typeof startDen>;

beforeEach(async () => {
  stop = new AbortController();
  den = startDen(
    { ...sampleHomelab("homelab", 0.001), database: openTestDatabase() },
    stop.signal,
  );
  for (let i = 0; i < 500; i++) {
    const { vms, backups } = den.state.read();
    if (
      den.state.updatesDriver() &&
      den.state.machinesDriver(home) &&
      vms.some(({ id }) => id === vmId) &&
      backups.some(({ machineId }) => machineId === home)
    ) {
      break;
    }
    await Bun.sleep(2);
  }
});
afterEach(() => stop.abort());

const route = () => vmCopyApi(den)["/api/backups/vm-copies"]!;

async function get(id = vmId): Promise<VmRecovery> {
  const request = new Request(`http://den/?id=${encodeURIComponent(id)}`);
  const response = await route().GET!(request, undefined as never);
  return (await response.json()) as VmRecovery;
}

async function start(body: Record<string, unknown>): Promise<Operation> {
  const request = new Request("http://den", {
    method: "POST",
    body: JSON.stringify(body),
  });
  const response = await route().POST!(request, undefined as never);
  return (await response.json()) as Operation;
}

async function finish(started: Operation): Promise<Operation> {
  for (let i = 0; i < 1000; i++) {
    const now = den.state.read().operations.find(({ id }) => id === started.id);
    if (now && now.status !== "running") return now;
    await Bun.sleep(2);
  }
  throw new Error("The operation didn't finish.");
}

async function post(body: Record<string, unknown>): Promise<Operation> {
  return await finish(await start(body));
}

async function refusalOf(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
    return "accepted";
  } catch (error) {
    if (error instanceof Problem) return `${error.status} ${error.message}`;
    throw error;
  }
}

function machineOf(text: string) {
  const found = read(text);
  if ("mistake" in found) throw new Error(found.mistake);
  return found.machine;
}

const settings = () => new MachineSettings(den.state, home);
const liveVm = () => den.state.read().vms.find(({ id }) => id === vmId);
const restoreBody = (plan: VmRecovery) => {
  const copy = plan.copies[0]!;
  return {
    id: vmId,
    action: "restore",
    revision: plan.revision,
    snapshot: copy.name,
    guid: copy.guid,
    to: plan.next!.to,
    disk: plan.next!.disk,
  };
};

test("the copies list shows a fresh disk and backup dataset without changing settings", async () => {
  const beforeText = await settings().read();
  const plan = await get();
  expect(plan).toMatchObject({
    revision: contentId(beforeText),
    name: "Home Assistant",
    machine: "Home server",
    disk: originalDisk,
    hasDisk: true,
    to: originalBackup,
    next: {
      disk: "fast/vms/home-assistant-restored",
      to: "tank/vms-restored",
    },
  });
  expect(plan.previous).toBeUndefined();
  expect(plan.problem).toBeUndefined();
  expect(plan.copies).toHaveLength(2);
  for (const copy of plan.copies) {
    expect(copy.name).toMatch(/^snakeden-copy-\d{8}T\d{6}Z$/);
    expect(copy.guid).toMatch(/^\d+$/);
    expect(Number.isNaN(Date.parse(copy.at))).toBe(false);
  }
  expect(new Set(plan.copies.map(({ name }) => name)).size).toBe(2);
  expect(new Set(plan.copies.map(({ guid }) => guid)).size).toBe(2);
  expect(await settings().read()).toBe(beforeText);
  expect(machineOf(beforeText).backup?.vms).toEqual([
    {
      name: "home-assistant",
      to: originalBackup,
      schedule: "0 4 * * *",
      keep: 7,
    },
  ]);
});

test("restoring a copy saves and applies the restored disk while keeping the original", async () => {
  const beforeText = await settings().read();
  const before = machineOf(beforeText);
  const plan = await get();
  const started = await start(restoreBody(plan));
  expect(started).toMatchObject({
    action: "restore-vm",
    title: "Restore Home Assistant to fast/vms/home-assistant-restored",
    target: { kind: "vm", id: vmId, name: "Home Assistant" },
  });
  const done = await finish(started);
  expect(done.status).toBe("succeeded");

  const afterText = await settings().read();
  expect(contentId(afterText)).not.toBe(contentId(beforeText));
  const after = machineOf(afterText);
  const beforeVm = before.vms.find(({ name }) => name === "home-assistant")!;
  const afterVm = after.vms.find(({ name }) => name === "home-assistant")!;
  expect(afterVm).toMatchObject({
    cpus: beforeVm.cpus,
    memory: beforeVm.memory,
    mac: beforeVm.mac,
    disk: "fast/vms/home-assistant-restored",
    previousDisk: originalDisk,
    previousBackup: originalBackup,
  });
  expect(after.backup?.vms).toEqual([
    {
      name: "home-assistant",
      to: "tank/vms-restored",
      schedule: "0 4 * * *",
      keep: 7,
    },
  ]);
  expect(after.backup?.folders).toEqual(before.backup?.folders);
  expect(after.backup?.targets).toEqual(before.backup?.targets);
  expect(liveVm()?.disk).toBe("fast/vms/home-assistant-restored");

  const places = await den.state.machinesDriver(home)!.findPlaces(home);
  expect(places.disks).toContain(originalDisk);
  expect(places.disks).toContain("fast/vms/home-assistant-restored");
});

test("reselecting a restored disk never writes to the original copies, even after switching back", async () => {
  expect((await post(restoreBody(await get()))).status).toBe("succeeded");
  const first = await settings().read();
  const second = changeVmDisk(first, "home-assistant", (await get()).next!);
  if ("mistake" in second) throw new Error(second.mistake);
  const back = changeVmDisk(second.text, "home-assistant", { rollback: true });
  if ("mistake" in back) throw new Error(back.mistake);
  const places = await settings().driver.findPlaces(home);
  for (const text of [first, second.text, back.text]) {
    const expected = machineOf(text).backup!.vms[0]!.to;
    expect(expected).not.toBe(originalBackup);
    const folders = machineOf(text).backup!.folders;
    const off = changeBackupSelection(
      text,
      buildSelection(text, places, { folders, vms: [] }),
    );
    if ("mistake" in off) throw new Error(off.mistake);
    const enabled = buildSelection(off.text, places, {
      folders,
      vms: [{ name: "home-assistant", pool: "tank" }],
    });
    expect(enabled.vms).toMatchObject([
      { name: "home-assistant", to: expected },
    ]);
  }
});

test("after a reload a restore can be rolled back to the original disk and backup dataset", async () => {
  const beforeText = await settings().read();
  const before = machineOf(beforeText);
  expect((await post(restoreBody(await get()))).status).toBe("succeeded");
  const restoredText = await settings().read();

  const reloaded = await get();
  expect(reloaded).toMatchObject({
    revision: contentId(restoredText),
    disk: "fast/vms/home-assistant-restored",
    hasDisk: true,
    to: "tank/vms-restored",
    previous: { disk: originalDisk, available: true },
    next: {
      disk: "fast/vms/home-assistant-restored-2",
      to: "tank/vms-restored-2",
    },
  });
  expect(reloaded.copies).toEqual([]);

  const wrongDisk = await refusalOf(() =>
    start({
      id: vmId,
      action: "rollback",
      revision: reloaded.revision,
      disk: "fast/vms/home-assistant-restored-2",
    }),
  );
  expect(wrongDisk).toContain("409");
  expect(wrongDisk).toContain(stale);
  expect(await settings().read()).toBe(restoredText);

  const started = await start({
    id: vmId,
    action: "rollback",
    revision: reloaded.revision,
    disk: originalDisk,
  });
  expect(started).toMatchObject({
    action: "rollback-vm",
    title: `Switch Home Assistant back to ${originalDisk}`,
    target: { kind: "vm", id: vmId, name: "Home Assistant" },
  });
  const done = await finish(started);
  expect(done.status).toBe("succeeded");

  const afterText = await settings().read();
  const after = machineOf(afterText);
  const beforeVm = before.vms.find(({ name }) => name === "home-assistant")!;
  const afterVm = after.vms.find(({ name }) => name === "home-assistant")!;
  expect(afterVm).toMatchObject({
    cpus: beforeVm.cpus,
    memory: beforeVm.memory,
    mac: beforeVm.mac,
    disk: originalDisk,
  });
  expect(afterVm).not.toHaveProperty("previousDisk");
  expect(afterVm).not.toHaveProperty("previousBackup");
  expect(after.backup).toEqual(before.backup);
  expect(liveVm()?.disk).toBe(originalDisk);

  const fresh = await get();
  expect(fresh).toMatchObject({
    revision: contentId(afterText),
    disk: originalDisk,
    hasDisk: true,
    to: originalBackup,
  });
  expect(fresh.previous).toBeUndefined();
  expect(fresh.copies).toHaveLength(2);
  expect(fresh.next).toEqual({
    disk: "fast/vms/home-assistant-restored-2",
    to: "tank/vms-restored-2",
  });
});

test("a later restore chooses another new disk and backup dataset", async () => {
  const first = await post(restoreBody(await get()));
  expect(first.status).toBe("succeeded");
  const reloaded = await get();
  const rollback = await post({
    id: vmId,
    action: "rollback",
    revision: reloaded.revision,
    disk: originalDisk,
  });
  expect(rollback.status).toBe("succeeded");
  const afterRollback = machineOf(await settings().read());
  expect(
    afterRollback.vms.find(({ name }) => name === "home-assistant"),
  ).toMatchObject({ disk: originalDisk });
  expect(afterRollback.backup?.vms).toEqual([
    {
      name: "home-assistant",
      to: originalBackup,
      schedule: "0 4 * * *",
      keep: 7,
    },
  ]);

  const again = await get();
  expect(again.next).toEqual({
    disk: "fast/vms/home-assistant-restored-2",
    to: "tank/vms-restored-2",
  });
  const second = await post(restoreBody(again));
  expect(second.status).toBe("succeeded");
  const after = machineOf(await settings().read());
  expect(after.vms.find(({ name }) => name === "home-assistant")).toMatchObject(
    {
      disk: "fast/vms/home-assistant-restored-2",
      previousDisk: originalDisk,
      previousBackup: originalBackup,
    },
  );
  expect(after.backup?.vms).toEqual([
    {
      name: "home-assistant",
      to: "tank/vms-restored-2",
      schedule: "0 4 * * *",
      keep: 7,
    },
  ]);
  expect(liveVm()?.disk).toBe("fast/vms/home-assistant-restored-2");
  const places = await den.state.machinesDriver(home)!.findPlaces(home);
  expect(places.disks).toContain(originalDisk);
  expect(places.disks).toContain("fast/vms/home-assistant-restored");
  expect(places.disks).toContain("fast/vms/home-assistant-restored-2");
});

test("stale snapshots, destinations and revisions are refused before anything changes", async () => {
  const beforeText = await settings().read();
  const before = machineOf(beforeText);
  const plan = await get();
  const valid = restoreBody(plan);

  const refuse = async (changes: Record<string, unknown>) => {
    const answer = await refusalOf(() => start({ ...valid, ...changes }));
    expect(answer).toContain("409");
    expect(answer).toContain(stale);
  };
  await refuse({ snapshot: "snakeden-copy-19990101T000000Z" });
  await refuse({ guid: "999" });
  await refuse({ to: "tank/elsewhere" });
  await refuse({ disk: "fast/vms/home-assistant-other" });
  await refuse({ revision: "another-revision" });

  expect(den.state.read().operations).toEqual([]);
  expect(await settings().read()).toBe(beforeText);
  expect(machineOf(await settings().read()).backup).toEqual(before.backup);
  expect(liveVm()?.disk).toBe(originalDisk);
  const places = await den.state.machinesDriver(home)!.findPlaces(home);
  expect(places.disks).not.toContain("fast/vms/home-assistant-restored");
});

test("only an owner browser on the main den can read or restore VM copies", async () => {
  const beforeText = await settings().read();
  const plan = await get();
  const valid = restoreBody(plan);

  expect(await refusalOf(() => asker.run("Laptop", () => get()))).toBe(
    "403 Open Backups in a browser to change these settings.",
  );
  expect(
    await refusalOf(() => asker.run("Laptop", () => start(valid))),
  ).toContain("403");
  den.state.setDens({
    role: "home",
    main: { url: "https://main.example", answers: true },
  });
  const elsewhere =
    "The home den can't do that. Use the main den at https://main.example.";
  expect(await refusalOf(() => get())).toContain(elsewhere);
  expect(await refusalOf(() => start(valid))).toContain(elsewhere);

  expect(den.state.read().operations).toEqual([]);
  expect(await settings().read()).toBe(beforeText);
  expect(machineOf(beforeText).backup?.vms).toEqual([
    {
      name: "home-assistant",
      to: originalBackup,
      schedule: "0 4 * * *",
      keep: 7,
    },
  ]);
  expect(liveVm()?.disk).toBe(originalDisk);
});

test("an offline copy pool is reported and does not prevent switching back", async () => {
  expect((await post(restoreBody(await get()))).status).toBe("succeeded");
  const driver = settings().driver;
  const places = await driver.findPlaces(home);
  const spy = spyOn(driver, "findPlaces").mockResolvedValue({
    ...places,
    pools: places.pools.filter((one) => one.name !== "tank"),
  });
  try {
    const plan = await get();
    expect(plan.problem).toContain("Open tank and try again");
    expect(plan.next).toBeUndefined();
    expect(plan.previous?.available).toBe(true);
    const done = await post({
      id: vmId,
      action: "rollback",
      revision: plan.revision,
      disk: originalDisk,
    });
    expect(done.status).toBe("succeeded");
    expect(liveVm()?.disk).toBe(originalDisk);
  } finally {
    spy.mockRestore();
  }
});

test("a restore fails without saving settings when the new disk is missing", async () => {
  const beforeText = await settings().read();
  const before = machineOf(beforeText);
  const plan = await get();
  const driver = den.state.machinesDriver(home)!;
  const real = driver.findPlaces.bind(driver);
  const spy = spyOn(driver, "findPlaces").mockImplementation(async (id) => {
    const places = await real(id);
    return {
      ...places,
      disks: places.disks.filter((disk) => disk !== plan.next!.disk),
    };
  });
  try {
    const done = await post(restoreBody(plan));
    expect(done.status).toBe("failed");
    expect(done.problem).toContain(
      `The disk ${plan.next!.disk} is missing. Check the pool and try again.`,
    );
  } finally {
    spy.mockRestore();
  }
  expect(await settings().read()).toBe(beforeText);
  expect(machineOf(await settings().read()).backup).toEqual(before.backup);
  expect(liveVm()?.disk).toBe(originalDisk);
});

test("a failed apply puts the previous VM and backup settings back", async () => {
  const beforeText = await settings().read();
  const before = machineOf(beforeText);
  const plan = await get();
  const driver = den.state.machinesDriver(home)!;
  const real = driver.changeMachine.bind(driver);
  let attempts = 0;
  const spy = spyOn(driver, "changeMachine").mockImplementation(
    async (machineId, save, progress, isTakenBack) => {
      attempts += 1;
      if (attempts === 1) {
        await save(contentId(beforeText));
        throw new Problem("The machine couldn't apply the restored disk.", 409);
      }
      return await real(machineId, save, progress, isTakenBack);
    },
  );
  try {
    const done = await post(restoreBody(plan));
    expect(done.status).toBe("failed");
    expect(done.problem).toContain(
      "The machine couldn't apply the restored disk.",
    );
    expect(done.problem).toContain("SnakeDen restored the previous settings.");
    expect(done.problem).toContain(`Check ${plan.next!.disk} before retrying.`);
    expect(done.problem).toContain(originalDisk);
    expect(attempts).toBe(2);
  } finally {
    spy.mockRestore();
  }
  expect(await settings().read()).toBe(beforeText);
  expect(machineOf(await settings().read()).backup).toEqual(before.backup);
  expect(machineOf(await settings().read()).vms).toEqual(before.vms);
  expect(liveVm()?.disk).toBe(originalDisk);
});
