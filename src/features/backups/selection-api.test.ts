import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { asker } from "../../core/asker.ts";
import { contentId } from "../../core/content-id.ts";
import { startDen } from "../../core/den.ts";
import { Problem } from "../../core/drivers.ts";
import { MachineSettings } from "../../core/machine-settings.ts";
import { openTestDatabase } from "../../core/test-database.ts";
import type { Operation } from "../../core/types.ts";
import { sampleHomelab } from "../../drivers/sample/index.ts";
import { home } from "../../drivers/sample/homelab.ts";
import type { SelectionOptions } from "./selection.ts";
import { selectionApi } from "./selection-api.ts";

let stop: AbortController;
let den: ReturnType<typeof startDen>;

beforeEach(async () => {
  stop = new AbortController();
  den = startDen(
    { ...sampleHomelab("homelab", 0.001), database: openTestDatabase() },
    stop.signal,
  );
  for (let i = 0; i < 500; i++) {
    if (den.state.updatesDriver() && den.state.machinesDriver(home)) break;
    await Bun.sleep(2);
  }
});
afterEach(() => stop.abort());

const route = () => selectionApi(den)["/api/backups/selection"]!;

async function get(machine = home): Promise<SelectionOptions> {
  const request = new Request(
    `http://den/?machine=${encodeURIComponent(machine)}`,
  );
  const response = await route().GET!(request, undefined as never);
  return (await response.json()) as SelectionOptions;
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

async function editText(edit: (text: string) => string): Promise<void> {
  const settings = new MachineSettings(den.state, home);
  await settings.change(
    (text) => {
      const next = edit(text);
      expect(next).not.toBe(text);
      return { text: next };
    },
    "Test settings",
    { step() {} },
  );
}

test("options list configured targets, online pools, folders, VMs and current choices", async () => {
  const options = await get();
  const settings = new MachineSettings(den.state, home);
  expect(options.revision).toBe(contentId(await settings.read()));
  expect(options.targets).toEqual(["Google Drive", "USB disk"]);
  expect(options.pools).toEqual(["fast", "tank"]);
  expect(options.folders).toEqual([
    "/mnt/fast",
    "/mnt/fast/projects",
    "/mnt/tank",
    "/mnt/tank/documents",
    "/mnt/tank/media",
    "/mnt/tank/media/films",
    "/mnt/tank/media/music",
    "/mnt/tank/photos",
    "/mnt/tank/photos/2025",
    "/mnt/tank/photos/2026",
  ]);
  expect(options.folders).not.toContain("/mnt/tank/scans");
  expect(options.isCut).toBeUndefined();
  expect(options.vmDisks).toEqual([
    { name: "home-assistant", disk: "fast/vms/home-assistant" },
    { name: "windows-11", disk: "fast/vms/windows-11" },
    { name: "linux-test", disk: "fast/vms/linux-test" },
    { name: "old-accounting", disk: "fast/vms/old-accounting" },
  ]);
  expect(options.selected).toEqual({
    folders: [{ path: "/mnt/tank/photos", to: ["USB disk"] }],
    vms: [
      {
        name: "home-assistant",
        to: "tank/vms",
        schedule: "0 4 * * *",
        keep: 7,
      },
    ],
  });
  expect(JSON.stringify(options)).not.toContain("SHARE_PASSWORD");
});

test("options leave out unrelated folders, self-recursive local targets and unavailable pools", async () => {
  const driver = den.state.machinesDriver(home)!;
  const real = driver.findPlaces.bind(driver);
  const places = await real(home);
  const spy = spyOn(driver, "findPlaces").mockResolvedValue({
    ...places,
    folders: [
      ...places.folders,
      "/mnt/other/data",
      "/mnt/tank/../fast/projects",
    ],
    isCut: true,
  });
  try {
    await editText((text) =>
      text
        .replace(
          'pools = ["fast", "tank"]',
          'pools = ["fast", "tank", "vault"]',
        )
        .replace(
          '[[backup.target]]\nname = "Google Drive"',
          '[[backup.target]]\nname = "Local"\nkind = "folder"\npath = "/mnt/tank/backups/home"\nschedule = "0 2 * * *"\n\n[[backup.target]]\nname = "Google Drive"',
        ),
    );
    const options = await get();
    expect(options.pools).toEqual(["fast", "tank"]);
    expect(options.targets).toContain("Local");
    expect(options.folders).toContain("/mnt/tank/photos");
    expect(options.folders).not.toContain("/mnt/tank");
    expect(options.folders).not.toContain("/mnt/other/data");
    expect(options.folders).not.toContain("/mnt/tank/../fast/projects");
    expect(options.isCut).toBe(true);
  } finally {
    spy.mockRestore();
  }
});

test("a selection can add, change and remove entries without touching other settings", async () => {
  const beforeText = await new MachineSettings(den.state, home).read();
  const options = await get();
  const started = await start({
    machine: home,
    revision: options.revision,
    folders: [
      { path: "/mnt/tank/photos", to: ["Google Drive", "USB disk"] },
      { path: "/mnt/tank/documents", to: ["Google Drive"] },
    ],
    vms: [
      { name: "home-assistant", pool: "tank" },
      { name: "windows-11", pool: "tank" },
    ],
  });
  expect(started).toMatchObject({
    action: "change-backup-selection",
    target: {
      kind: "backup",
      id: `${home}/settings/selection`,
      name: "Home server",
    },
  });
  const done = await finish(started);
  expect(done.status).toBe("succeeded");

  const afterText = await new MachineSettings(den.state, home).read();
  const beforeData = Bun.TOML.parse(beforeText) as Record<string, unknown>;
  const afterData = Bun.TOML.parse(afterText) as Record<string, unknown>;
  for (const key of Object.keys(beforeData)) {
    if (key === "backup") continue;
    expect(afterData[key]).toEqual(beforeData[key]);
  }
  const beforeBackup = beforeData.backup as Record<string, unknown>;
  const afterBackup = afterData.backup as Record<string, unknown>;
  expect(afterBackup.target).toEqual(beforeBackup.target);
  expect(afterText).toContain("# The server in the living room");

  const after = await get();
  expect(after.revision).not.toBe(options.revision);
  expect(after.selected.folders).toEqual([
    { path: "/mnt/tank/photos", to: ["Google Drive", "USB disk"] },
    { path: "/mnt/tank/documents", to: ["Google Drive"] },
  ]);
  expect(after.selected.vms).toEqual([
    {
      name: "home-assistant",
      to: "tank/vms",
      schedule: "0 4 * * *",
      keep: 7,
    },
    {
      name: "windows-11",
      to: "tank/vms",
      schedule: "0 4 * * *",
      keep: 7,
    },
  ]);

  const removed = await post({
    machine: home,
    revision: after.revision,
    folders: [{ path: "/mnt/tank/photos", to: ["USB disk"] }],
    vms: [],
  });
  expect(removed.status).toBe("succeeded");
  expect((await get()).selected).toEqual({
    folders: [{ path: "/mnt/tank/photos", to: ["USB disk"] }],
    vms: [],
  });
});

test("an unchanged pool keeps the exact VM destination, schedule and keep", async () => {
  await editText((text) =>
    text.replace(
      'to = "tank/vms"\nschedule = "0 4 * * *"\nkeep = 7',
      'to = "tank/custom/copies"\nschedule = "30 3 * * *"\nkeep = 4',
    ),
  );
  const options = await get();
  expect(options.selected.vms).toEqual([
    {
      name: "home-assistant",
      to: "tank/custom/copies",
      schedule: "30 3 * * *",
      keep: 4,
    },
  ]);
  const done = await post({
    machine: home,
    revision: options.revision,
    folders: [{ path: "/mnt/tank/photos", to: ["Google Drive"] }],
    vms: [{ name: "home-assistant", pool: "tank" }],
  });
  expect(done.status).toBe("succeeded");
  const after = await get();
  expect(after.selected.folders).toEqual([
    { path: "/mnt/tank/photos", to: ["Google Drive"] },
  ]);
  expect(after.selected.vms).toEqual([
    {
      name: "home-assistant",
      to: "tank/custom/copies",
      schedule: "30 3 * * *",
      keep: 4,
    },
  ]);
});

test("settings changed since the page looked are refused before and inside the edit", async () => {
  const options = await get();
  await editText((text) => `${text}\n# changed elsewhere\n`);
  const answer = await refusalOf(() =>
    start({ machine: home, revision: options.revision, folders: [], vms: [] }),
  );
  expect(answer).toContain("409");
  expect(answer).toContain("changed");
  expect(den.state.read().operations).toEqual([]);

  const fresh = await get();
  const driver = den.state.machinesDriver(home)!;
  const real = driver.findPlaces.bind(driver);
  let touched = false;
  const spy = spyOn(driver, "findPlaces").mockImplementation(async (id) => {
    const places = await real(id);
    if (!touched) {
      touched = true;
      await editText((text) => `${text}\n# changed meanwhile\n`);
    }
    return places;
  });
  try {
    const done = await post({
      machine: home,
      revision: fresh.revision,
      folders: fresh.selected.folders,
      vms: fresh.selected.vms.map(({ name, to }) => ({
        name,
        pool: to.split("/")[0]!,
      })),
    });
    expect(done.status).toBe("failed");
    expect(done.problem).toContain("changed");
  } finally {
    spy.mockRestore();
  }
});

test("only an owner browser on the main den can read or change the selection", async () => {
  const options = await get();
  const body = {
    machine: home,
    revision: options.revision,
    folders: [],
    vms: [],
  };
  expect(await refusalOf(() => asker.run("Laptop", () => get()))).toBe(
    "403 Open Backups in a browser to change these settings.",
  );
  expect(
    await refusalOf(() => asker.run("Laptop", () => start(body))),
  ).toContain("403");
  den.state.setDens({
    role: "home",
    main: { url: "https://main.example", answers: true },
  });
  expect(await refusalOf(() => get())).toContain(
    "The home den can't do that. Use the main den at https://main.example.",
  );
  expect(await refusalOf(() => start(body))).toContain(
    "The home den can't do that. Use the main den at https://main.example.",
  );
});

test("invalid picks are refused before anything changes", async () => {
  const options = await get();
  const attempt = (
    folders: { path: string; to: string[] }[],
    vms: { name: string; pool: string }[],
  ) =>
    refusalOf(() =>
      start({
        machine: home,
        revision: options.revision,
        folders,
        vms,
      }),
    );
  expect(
    await attempt(
      [
        { path: "/mnt/tank/photos", to: ["USB disk"] },
        { path: "/mnt/tank/photos", to: ["USB disk"] },
      ],
      [],
    ),
  ).toContain("selected twice");
  expect(
    await attempt(
      [],
      [
        { name: "home-assistant", pool: "tank" },
        { name: "home-assistant", pool: "tank" },
      ],
    ),
  ).toContain("selected twice");
  expect(
    await attempt([{ path: "/mnt/tank/photos", to: ["Nowhere"] }], []),
  ).toContain(`"Nowhere" isn't a backup destination`);
  expect(await attempt([{ path: "/mnt/tank/photos", to: [] }], [])).toContain(
    "where",
  );
  expect(
    await attempt(
      [{ path: "/mnt/tank/photos", to: ["USB disk", "USB disk"] }],
      [],
    ),
  ).toContain("twice");
  expect(
    await attempt([{ path: "/srv/docs", to: ["USB disk"] }], []),
  ).toContain("below /mnt");
  expect(
    await attempt(
      [{ path: "/mnt/tank/../fast/projects", to: ["USB disk"] }],
      [],
    ),
  ).toContain("below /mnt");
  expect(
    await attempt([{ path: "/mnt/media/docs", to: ["USB disk"] }], []),
  ).toContain("isn't configured");
  expect(
    await attempt([{ path: "/mnt/tank/missing", to: ["USB disk"] }], []),
  ).toContain("doesn't exist");
  expect(await attempt([], [{ name: "ghost", pool: "tank" }])).toContain(
    "VM ghost isn't on this machine",
  );
  expect(
    await attempt([], [{ name: "home-assistant", pool: "fast" }]),
  ).toContain("same pool");
  expect(
    await attempt([], [{ name: "home-assistant", pool: "nowhere" }]),
  ).toContain("pool nowhere isn't configured");
  expect(
    await refusalOf(() =>
      start({
        machine: home,
        revision: options.revision,
        folders: "nope",
        vms: [],
      }),
    ),
  ).toContain("isn't valid");
  expect(den.state.read().operations).toEqual([]);
});

test("a VM whose disk is a file is shown but cannot be selected", async () => {
  await editText((text) =>
    text.replace(
      "[[backup.target]]",
      '[[vm]]\nname = "file-vm"\ncpus = 1\nmemory = "1GiB"\ndisk = "/var/lib/vms/file.raw"\nmac = "02:00:00:00:00:99"\n\n[[backup.target]]',
    ),
  );
  const options = await get();
  expect(options.vmDisks).toContainEqual({
    name: "file-vm",
    disk: "/var/lib/vms/file.raw",
  });
  expect(
    await refusalOf(() =>
      start({
        machine: home,
        revision: options.revision,
        folders: [],
        vms: [{ name: "file-vm", pool: "tank" }],
      }),
    ),
  ).toContain("disk of file-vm is a file");
});

test("existing choices on an unavailable pool can be kept or removed", async () => {
  await editText((text) =>
    text
      .replace('pools = ["fast", "tank"]', 'pools = ["fast", "tank", "vault"]')
      .replace(
        '[[backup.folder]]\npath = "/mnt/tank/photos"',
        '[[backup.folder]]\npath = "/mnt/vault/archive"',
      )
      .replace('to = "tank/vms"', 'to = "vault/vms"'),
  );
  const options = await get();
  expect(options.pools).toEqual(["fast", "tank"]);
  expect(options.folders).not.toContain("/mnt/vault/archive");
  expect(options.selected).toEqual({
    folders: [{ path: "/mnt/vault/archive", to: ["USB disk"] }],
    vms: [
      {
        name: "home-assistant",
        to: "vault/vms",
        schedule: "0 4 * * *",
        keep: 7,
      },
    ],
  });
  const kept = await post({
    machine: home,
    revision: options.revision,
    folders: options.selected.folders,
    vms: [{ name: "home-assistant", pool: "vault" }],
  });
  expect(kept.status).toBe("succeeded");
  const afterKeep = await get();
  expect(afterKeep.selected).toEqual(options.selected);
  const removed = await post({
    machine: home,
    revision: afterKeep.revision,
    folders: [],
    vms: [],
  });
  expect(removed.status).toBe("succeeded");
  expect((await get()).selected).toEqual({ folders: [], vms: [] });
});

test("a custom deeper folder is allowed only when the list cannot reach it", async () => {
  const options = await get();
  const deeper = "/mnt/tank/photos/2025/january/week";
  const done = await post({
    machine: home,
    revision: options.revision,
    folders: [{ path: deeper, to: ["Google Drive"] }],
    vms: [],
  });
  expect(done.status).toBe("succeeded");
  expect((await get()).selected.folders).toEqual([
    { path: deeper, to: ["Google Drive"] },
  ]);

  const next = await get();
  const driver = den.state.machinesDriver(home)!;
  const real = driver.findPlaces.bind(driver);
  const places = await real(home);
  const spy = spyOn(driver, "findPlaces").mockResolvedValue({
    ...places,
    folders: places.folders.filter((path) => path !== "/mnt/tank/documents"),
    isCut: true,
  });
  try {
    const cut = await post({
      machine: home,
      revision: next.revision,
      folders: [
        { path: deeper, to: ["Google Drive"] },
        { path: "/mnt/tank/documents", to: ["USB disk"] },
      ],
      vms: [],
    });
    expect(cut.status).toBe("succeeded");
    expect((await get()).selected.folders).toEqual([
      { path: deeper, to: ["Google Drive"] },
      { path: "/mnt/tank/documents", to: ["USB disk"] },
    ]);
  } finally {
    spy.mockRestore();
  }
});
