import { expect, test } from "bun:test";
import { changeBackupSelection } from "../../config/change-backup.ts";
import { readMachine } from "../../config/machine.ts";
import { startDen } from "../../core/den.ts";
import type { BackupsDriver, MachinesDriver } from "../../core/drivers.ts";
import { MachineSettings } from "../../core/machine-settings.ts";
import { openTestDatabase } from "../../core/test-database.ts";
import type { MachineBackups } from "../../core/types.ts";
import { backupsApi } from "../../features/backups/api.ts";
import { sampleHomelab } from "./index.ts";
import { sampleSettings } from "./machine-settings.ts";

const home = "home-server";

test("the sample machine.toml has its backup targets, folder, and VM copy", () => {
  const problems: string[] = [];
  const machine = readMachine(sampleSettings, (problem) =>
    problems.push(problem),
  );
  expect(problems).toEqual([]);
  expect(machine.backup?.targets.map(({ name, kind }) => [name, kind])).toEqual(
    [
      ["Google Drive", "rclone"],
      ["USB disk", "disk"],
    ],
  );
  expect(machine.backup?.folders).toEqual([
    { path: "/mnt/tank/photos", to: ["USB disk"] },
  ]);
  expect(machine.backup?.vms).toEqual([
    {
      name: "home-assistant",
      to: "tank/vms",
      schedule: "0 4 * * *",
      keep: 7,
    },
  ]);
  expect(machine.vms.find(({ name }) => name === "home-assistant")?.disk).toBe(
    "fast/vms/home-assistant",
  );
});

test("the home-assistant copies are listed and restore to a new disk", async () => {
  const { drivers } = sampleHomelab("homelab", 0.001);
  const backups = drivers.find(
    (driver) => driver.id === "sample-backups",
  ) as BackupsDriver;
  const storage = drivers.find(
    (driver) => "findPlaces" in driver,
  ) as MachinesDriver;

  const listed = await backups.listVmCopies(home, "home-assistant");
  expect(listed.disk).toBe("fast/vms/home-assistant");
  expect(listed.to).toBe("tank/vms");
  expect(listed.copies).toHaveLength(2);
  for (const copy of listed.copies) {
    expect(copy.name).toMatch(/^snakeden-copy-\d{8}T\d{6}Z$/);
    expect(copy.guid).toMatch(/^\d+$/);
    expect(Number.isNaN(Date.parse(copy.at))).toBe(false);
  }
  expect(new Set(listed.copies.map(({ name }) => name)).size).toBe(2);
  expect(new Set(listed.copies.map(({ guid }) => guid)).size).toBe(2);
  expect(Date.parse(listed.copies[0]!.at)).toBeGreaterThan(
    Date.parse(listed.copies[1]!.at),
  );
  const before = await storage.findPlaces(home);
  expect(before.disks).toContain("fast/vms/home-assistant");

  const [copy] = listed.copies;
  const request = {
    source: listed.disk,
    to: listed.to,
    snapshot: copy!.name,
    guid: copy!.guid,
    disk: "fast/vms/home-assistant-restored",
  };
  const steps: string[] = [];
  await backups.restoreVmCopy(home, "home-assistant", request, {
    step: (title) => void steps.push(title),
  });
  expect(steps).toContain("Restoring the disk of home-assistant");
  const after = await storage.findPlaces(home);
  expect(after.disks).toContain("fast/vms/home-assistant");
  expect(after.disks).toContain("fast/vms/home-assistant-restored");
  expect((await backups.listVmCopies(home, "home-assistant")).copies).toEqual(
    listed.copies,
  );

  const progress = { step() {} };
  await expect(
    backups.restoreVmCopy(home, "home-assistant", request, progress),
  ).rejects.toThrow("is already there");
  await expect(
    backups.restoreVmCopy(
      home,
      "home-assistant",
      { ...request, disk: "fast/vms/another", source: "fast/vms/other" },
      progress,
    ),
  ).rejects.toThrow("Look at its copies again");
  await expect(
    backups.restoreVmCopy(
      home,
      "home-assistant",
      { ...request, disk: "fast/vms/another", to: "tank/old" },
      progress,
    ),
  ).rejects.toThrow("Look at them again");
  await expect(
    backups.restoreVmCopy(
      home,
      "home-assistant",
      {
        ...request,
        disk: "fast/vms/another",
        snapshot: "snakeden-copy-19990101T000000Z",
      },
      progress,
    ),
  ).rejects.toThrow("doesn't have the snapshot");
  await expect(
    backups.restoreVmCopy(
      home,
      "home-assistant",
      { ...request, disk: "fast/vms/another", guid: "999" },
      progress,
    ),
  ).rejects.toThrow("has changed");
  await expect(
    backups.restoreVmCopy(
      home,
      "home-assistant",
      { ...request, disk: "tank/vms/home-assistant-restored" },
      progress,
    ),
  ).rejects.toThrow("next to fast/vms/home-assistant");
  await expect(
    backups.restoreVmCopy(
      home,
      "home-assistant",
      { ...request, disk: "fast/vms/Bad Name" },
      progress,
    ),
  ).rejects.toThrow("lowercase letters, numbers, and hyphens");
  expect((await storage.findPlaces(home)).disks).toEqual(after.disks);
});

test("MachineSettings.change shows backup choices and VM copies right away", async () => {
  const stop = new AbortController();
  const systems = sampleHomelab("homelab", 0.001);
  const den = startDen(
    { ...systems, database: openTestDatabase() },
    stop.signal,
  );
  const backups = systems.drivers.find(
    (driver) => driver.id === "sample-backups",
  ) as BackupsDriver;
  const ready = async (test: () => boolean) => {
    for (let i = 0; i < 400; i++) {
      if (test()) return;
      await Bun.sleep(2);
    }
    throw new Error("The sample den didn't get ready.");
  };
  const own = (): MachineBackups =>
    den.state.read().backups.find(({ machineId }) => machineId === home)!;
  try {
    await ready(
      () =>
        den.state.read().machines.some(({ id }) => id === home) &&
        own() !== undefined &&
        den.state.updatesDriver() !== undefined,
    );
    const before = structuredClone(own());
    const beforePhotos = before.items.find(
      ({ id }) => id === "folder:/mnt/tank/photos",
    )!;
    const usbCopy = beforePhotos.copies.find(
      ({ target }) => target === "USB disk",
    )!;
    const settings = new MachineSettings(den.state, home);

    await settings.change(
      (text) =>
        changeBackupSelection(text, {
          folders: [
            { path: "/mnt/tank/photos", to: ["Google Drive", "USB disk"] },
          ],
          vms: [
            {
              name: "home-assistant",
              to: "tank/vms",
              schedule: "0 4 * * *",
              keep: 7,
            },
            {
              name: "windows-11",
              to: "tank/copies",
              schedule: "0 5 * * *",
              keep: 3,
            },
          ],
        }),
      "Change the backup choices",
      { step() {} },
    );

    const changed = own();
    expect(changed.targets.map(({ name }) => name)).toEqual([
      "Google Drive",
      "USB disk",
    ]);
    expect(changed.targets[0]).toMatchObject({
      goodAt: before.targets[0]!.goodAt,
      test: before.targets[0]!.test,
    });
    const photos = changed.items.find(
      ({ id }) => id === "folder:/mnt/tank/photos",
    )!;
    expect(photos.copies).toEqual([{ target: "Google Drive" }, usbCopy]);
    const windows = changed.items.find(({ id }) => id === "vm:windows-11")!;
    expect(windows.copies).toEqual([{ target: "Another pool" }]);
    expect(await backups.listVmCopies(home, "windows-11")).toEqual({
      disk: "fast/vms/windows-11",
      to: "tank/copies",
      copies: [],
    });

    await settings.change(
      (text) =>
        changeBackupSelection(text, {
          folders: [{ path: "/mnt/tank/photos", to: ["USB disk"] }],
          vms: [
            {
              name: "home-assistant",
              to: "tank/copies",
              schedule: "0 4 * * *",
              keep: 7,
            },
          ],
        }),
      "Move the VM copies",
      { step() {} },
    );
    const moved = own();
    const photosAgain = moved.items.find(
      ({ id }) => id === "folder:/mnt/tank/photos",
    )!;
    expect(photosAgain.copies).toEqual([usbCopy]);
    expect(
      moved.items.find(({ id }) => id === "vm:windows-11"),
    ).toBeUndefined();
    expect(
      moved.items.find(({ id }) => id === "vm:home-assistant")!.copies,
    ).toEqual([{ target: "Another pool" }]);
    expect(await backups.listVmCopies(home, "home-assistant")).toEqual({
      disk: "fast/vms/home-assistant",
      to: "tank/copies",
      copies: [],
    });
  } finally {
    stop.abort();
  }
});

test("a new backup target from the API appears without invented copies", async () => {
  const stop = new AbortController();
  const systems = sampleHomelab("homelab", 0.001);
  const den = startDen(
    { ...systems, database: openTestDatabase() },
    stop.signal,
  );
  const own = (): MachineBackups =>
    den.state.read().backups.find(({ machineId }) => machineId === home)!;
  try {
    for (let i = 0; i < 400 && (!own() || !den.state.updatesDriver()); i++) {
      await Bun.sleep(2);
    }
    const route = backupsApi(den)["/api/backups/targets"]!;
    const answer = await route.POST!(
      new Request("http://den/api/backups/targets", {
        method: "POST",
        body: JSON.stringify({
          machine: home,
          name: "Pocket disk",
          kind: "disk",
          uuid: "0b2a7a52-5d0c",
          everyDays: 14,
        }),
      }),
      undefined as never,
    );
    const started = (await answer.json()) as { id: string };
    for (let i = 0; i < 400; i++) {
      const operation = den.operations
        .page({})
        .operations.find(({ id }) => id === started.id);
      if (operation && operation.status !== "running") {
        expect(operation.status).toBe("succeeded");
        break;
      }
      await Bun.sleep(2);
    }
    const ownNow = own();
    const pocket = ownNow.targets.find(({ name }) => name === "Pocket disk")!;
    expect(pocket).toMatchObject({
      id: `${home}/Pocket disk`,
      kind: "disk",
      problems: [],
    });
    expect(pocket.goodAt).toBeUndefined();
    const photos = ownNow.items.find(
      ({ id }) => id === "folder:/mnt/tank/photos",
    )!;
    expect(photos.copies.map(({ target }) => target)).toEqual(["USB disk"]);
    const app = ownNow.items.find(({ kind }) => kind === "app")!;
    expect(app.copies.find(({ target }) => target === "Pocket disk")).toEqual({
      target: "Pocket disk",
    });
  } finally {
    stop.abort();
  }
});
