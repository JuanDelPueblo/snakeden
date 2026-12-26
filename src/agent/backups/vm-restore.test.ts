import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBackups } from "./backups.ts";
import { fakeBackups } from "./fake-backups.ts";
import { backupLayoutOf } from "./layout.ts";
import { BackupState } from "./state.ts";
import { VmCopies, type VmCopy } from "./vm-copies.ts";

const machineToml = `pools = ["tank", "vault"]
[network]
address = "192.0.2.2/24"
gateway = "192.0.2.1"
dns = []
bridge = "br0"
[[vm]]
name = "dev"
cpus = 1
memory = "1GiB"
disk = "tank/vms/dev"
mac = "02:00:00:00:00:01"
[[backup.vm]]
name = "dev"
to = "vault/vms"
schedule = "30 3 * * *"
`;

const request = {
  source: "tank/vms/dev",
  to: "vault/vms",
  snapshot: "snakeden-copy-20260105T030000Z",
  guid: "42",
  disk: "tank/vms/dev-new",
};
const copies = [
  {
    name: "snakeden-copy-20260105T030000Z",
    guid: "42",
    at: "2026-01-05T03:00:00.000Z",
  },
];

let folder: string;
let saved: Record<string, PropertyDescriptor | undefined> = {};

function stub(name: "copy" | "list" | "restore", method: unknown) {
  const proto = VmCopies.prototype as unknown as Record<string, unknown>;
  if (!(name in saved))
    saved[name] = Object.getOwnPropertyDescriptor(proto, name);
  Object.defineProperty(proto, name, {
    configurable: true,
    writable: true,
    value: method,
  });
}

function service(source: string | (() => string) = machineToml) {
  const toml = typeof source === "function" ? source : () => source;
  return createBackups({
    machine: "home",
    root: folder,
    keyFile: join(folder, "key"),
    files: async () => ({ machineToml: toml() }),
    engine: {
      list: async () => [],
      restoreData: async () => {
        throw new Error("No app is restored here.");
      },
    },
    run: async () => {
      throw new Error("Listing copies must not need the original disk.");
    },
  });
}

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "vm-restore-"));
});
afterEach(() => {
  const proto = VmCopies.prototype as unknown as Record<string, unknown>;
  for (const [name, descriptor] of Object.entries(saved)) {
    if (descriptor) Object.defineProperty(proto, name, descriptor);
    else Reflect.deleteProperty(proto, name);
  }
  saved = {};
  setSystemTime();
  rmSync(folder, { recursive: true, force: true });
});

test("copies are listed from the settings, even when the original disk is gone", async () => {
  const seen: VmCopy[] = [];
  stub("list", async (vm: VmCopy) => {
    seen.push(vm);
    return copies;
  });
  const backups = service();
  expect(await backups.listVmCopies("dev")).toEqual({
    disk: "tank/vms/dev",
    to: "vault/vms",
    copies,
  });
  expect(seen).toMatchObject([
    { name: "dev", disk: "tank/vms/dev", to: "vault/vms" },
  ]);
  await expect(backups.listVmCopies("other")).rejects.toThrow(
    'machine.toml has no backup of a VM "other".',
  );
});

test("a restore is refused when the disk or the copy place changed", async () => {
  const asked: unknown[] = [];
  stub("restore", async (...args: unknown[]) => void asked.push(args));
  stub("list", async () => copies);
  let toml = machineToml;
  const backups = createBackups({
    machine: "home",
    root: folder,
    keyFile: join(folder, "key"),
    files: async () => ({ machineToml: toml }),
    engine: {
      list: async () => [],
      restoreData: async () => {
        throw new Error("No app is restored here.");
      },
    },
    run: async () => {
      throw new Error("No program runs here.");
    },
  });
  // Read the settings once, so that the check can't be from the cache only.
  expect((await backups.listVmCopies("dev")).disk).toBe("tank/vms/dev");
  toml = toml.replace('disk = "tank/vms/dev"', 'disk = "tank/vms/other"');
  await expect(backups.restoreVmCopy("dev", request)).rejects.toThrow(
    "Look at its copies again",
  );
  toml = toml
    .replace('disk = "tank/vms/other"', 'disk = "tank/vms/dev"')
    .replace('to = "vault/vms"', 'to = "vault/other"');
  await expect(backups.restoreVmCopy("dev", request)).rejects.toThrow(
    "Look at them again",
  );
  expect(asked).toEqual([]);
});

test("a restore to a new disk passes its snapshot on, and a hold waits instead of stopping it", async () => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const calls: {
    vm: VmCopy;
    request: { snapshot: string; guid: string; disk: string };
    signal?: AbortSignal;
  }[] = [];
  stub(
    "restore",
    async (
      vm: VmCopy,
      from: { snapshot: string; guid: string; disk: string },
      step: (title: string) => void,
      signal?: AbortSignal,
    ) => {
      calls.push({ vm, request: from, signal });
      step("Restoring the disk");
      started.resolve();
      await release.promise;
    },
  );
  const backups = service();
  const steps: string[] = [];
  const running = backups.restoreVmCopy("dev", request, (title) =>
    steps.push(title),
  );
  await started.promise;
  expect(steps).toEqual(["Restoring the disk"]);
  expect(calls[0]).toMatchObject({
    vm: { name: "dev", disk: "tank/vms/dev", to: "vault/vms" },
    request: {
      snapshot: request.snapshot,
      guid: request.guid,
      disk: request.disk,
    },
  });
  expect(calls[0]!.request).not.toHaveProperty("source");
  await expect(backups.copyVm("dev")).rejects.toThrow(
    "Something else runs there",
  );
  await expect(
    backups.restoreVmCopy("dev", { ...request, disk: "tank/vms/dev-2" }),
  ).rejects.toThrow("Something else runs there");

  let held = false;
  const holding = backups.hold().then((letGo) => {
    held = true;
    return letGo;
  });
  await Bun.sleep(10);
  expect(held).toBe(false);
  expect(calls[0]!.signal?.aborted).toBe(false);
  release.resolve();
  await running;
  const letGo = await holding;
  expect(calls[0]!.signal?.aborted).toBe(false);
  letGo();
});

test("a copy that runs keeps a restore away from the same VM", async () => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  stub("copy", async () => {
    started.resolve();
    await release.promise;
  });
  const backups = service();
  const copying = backups.copyVm("dev");
  await started.promise;
  await expect(backups.restoreVmCopy("dev", request)).rejects.toThrow(
    "Something else runs there",
  );
  release.resolve();
  await copying;
});

test("the fake backups keep VM copies, restore to a new disk, and keep the original copies", async () => {
  const backups = fakeBackups({
    root: folder,
    store: join(folder, "copies"),
    files: async () => ({ machineToml }),
    engine: {
      list: async () => [],
      restoreData: async () => {
        throw new Error("No app is restored here.");
      },
    },
  });
  expect(await backups.listVmCopies("dev")).toEqual({
    disk: "tank/vms/dev",
    to: "vault/vms",
    copies: [],
  });
  await backups.copyVm("dev");
  const [first] = (await backups.listVmCopies("dev")).copies;
  expect(first).toBeDefined();
  const copy = first!;
  expect(copy).toMatchObject({
    name: expect.stringMatching(/^snakeden-copy-\d{8}T\d{6}Z$/),
    guid: expect.stringMatching(/^\d+$/),
    at: expect.any(String),
  });
  await expect(
    backups.restoreVmCopy("dev", { ...request, source: "tank/vms/old" }),
  ).rejects.toThrow("Look at its copies again");
  const from = { ...request, snapshot: copy.name, guid: copy.guid };
  await backups.restoreVmCopy("dev", from);
  await expect(backups.restoreVmCopy("dev", from)).rejects.toThrow(
    "is there already",
  );
  expect((await backups.listVmCopies("dev")).copies).toEqual([copy]);
  expect((await backups.report()).vms).toMatchObject([
    { name: "dev", goodAt: copy.at },
  ]);
});

test("VM backup state belongs to the disk and copy place, and switching back keeps it", () => {
  const layout = backupLayoutOf(folder);
  const dev = { name: "dev", disk: "tank/vms/dev", to: "vault/vms" };
  const otherDisk = { ...dev, disk: "tank/vms/other" };
  const otherPlace = { ...dev, to: "vault/other" };
  const at = "2026-01-05T03:00:00.000Z";
  const state = new BackupState(layout);
  state.updateVm(dev, { startedAt: at, goodAt: at });
  expect(state.vm(dev)).toMatchObject({ ...dev, startedAt: at, goodAt: at });
  for (const other of [otherDisk, otherPlace]) {
    expect(state.vm(other)).toMatchObject({
      name: "dev",
      disk: other.disk,
      to: other.to,
      since: "",
    });
    expect(state.vm(other)).not.toHaveProperty("goodAt");
    expect(state.vm(other)).not.toHaveProperty("startedAt");
  }
  const later = "2026-01-06T03:00:00.000Z";
  state.updateVm(otherDisk, { startedAt: later, goodAt: later });
  expect(state.vm(dev).goodAt).toBe(at);
  const reloaded = new BackupState(layout);
  expect(reloaded.vm(otherDisk).goodAt).toBe(later);
  expect(reloaded.vm(dev).goodAt).toBe(at);
});

test("a state from an older version is kept only when its VM name picks one disk and place", () => {
  const layout = backupLayoutOf(folder);
  mkdirSync(layout.top, { recursive: true });
  const at = "2026-01-05T03:00:00.000Z";
  writeFileSync(
    layout.state,
    JSON.stringify({
      targets: [],
      vms: [
        { name: "dev", since: at, startedAt: at, goodAt: at },
        { name: "gone", since: at, goodAt: at },
        { name: "twice", since: at, goodAt: at },
      ],
      halfRestored: [],
    }),
  );
  const dev = { name: "dev", disk: "tank/vms/dev", to: "vault/vms" };
  const twice = [
    { name: "twice", disk: "tank/vms/a", to: "vault/vms" },
    { name: "twice", disk: "tank/vms/b", to: "vault/vms" },
  ];
  const state = new BackupState(layout);
  // Until it is attributed, a VM doesn't claim an entry that names no disk or place.
  expect(state.vm(dev)).toMatchObject({ since: "" });
  expect(state.vm(dev)).not.toHaveProperty("goodAt");
  state.adoptLegacyVms([dev, ...twice]);
  expect(state.vm(dev)).toMatchObject({
    ...dev,
    startedAt: at,
    goodAt: at,
  });
  const gone = { name: "gone", disk: "tank/vms/gone", to: "vault/vms" };
  state.adoptLegacyVms([gone]);
  expect(state.vm(gone)).toMatchObject({ since: "" });
  expect(state.vm(gone)).not.toHaveProperty("goodAt");
  for (const vm of twice) expect(state.vm(vm)).not.toHaveProperty("goodAt");
  const kept = JSON.parse(readFileSync(layout.state, "utf8")) as {
    vms: { name: string; disk?: string; to?: string }[];
  };
  expect(kept.vms).toEqual([
    expect.objectContaining({ name: "dev", disk: dev.disk, to: dev.to }),
  ]);
});

test("switching the disk or copy place clears coverage and keeps the earlier one for switching back", async () => {
  setSystemTime(new Date("2026-01-05T03:00:00Z"));
  stub("copy", async () => {});
  let toml = machineToml;
  const backups = service(() => toml);
  await backups.copyVm("dev");
  const first = (await backups.report()).vms[0]!;
  expect(first).toMatchObject({
    name: "dev",
    goodAt: "2026-01-05T03:00:00.000Z",
    nextAt: "2026-01-05T03:30:00.000Z",
  });
  setSystemTime(new Date("2026-01-05T03:40:00Z"));
  toml = machineToml.replace(
    'disk = "tank/vms/dev"',
    'disk = "tank/vms/other"',
  );
  const movedDisk = (await backups.report()).vms[0]!;
  expect(movedDisk).not.toHaveProperty("goodAt");
  expect(movedDisk.nextAt).toBe("2026-01-06T03:30:00.000Z");
  toml = machineToml.replace('to = "vault/vms"', 'to = "vault/other"');
  const movedPlace = (await backups.report()).vms[0]!;
  expect(movedPlace).not.toHaveProperty("goodAt");
  expect(movedPlace.nextAt).toBe("2026-01-06T03:30:00.000Z");
  toml = machineToml;
  const back = (await backups.report()).vms[0]!;
  expect(back).toMatchObject({
    name: "dev",
    goodAt: first.goodAt,
    nextAt: "2026-01-05T03:30:00.000Z",
  });
});

test("a copy that finishes after the settings change records the disk and place that it copied", async () => {
  setSystemTime(new Date("2026-01-05T03:00:00Z"));
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  stub("copy", async () => {
    started.resolve();
    await release.promise;
  });
  let toml = machineToml;
  const backups = service(() => toml);
  const copying = backups.copyVm("dev");
  await started.promise;
  toml = machineToml.replace(
    'disk = "tank/vms/dev"',
    'disk = "tank/vms/other"',
  );
  release.resolve();
  await copying;
  expect((await backups.report()).vms[0]).not.toHaveProperty("goodAt");
  toml = machineToml;
  expect((await backups.report()).vms[0]!.goodAt).toBe(
    "2026-01-05T03:00:00.000Z",
  );
});

test("a state from an older version keeps its VM coverage when machine.toml names the same VM", async () => {
  const layout = backupLayoutOf(folder);
  mkdirSync(layout.top, { recursive: true });
  const at = "2026-01-05T03:00:00.000Z";
  writeFileSync(
    layout.state,
    JSON.stringify({
      targets: [],
      vms: [{ name: "dev", since: at, startedAt: at, goodAt: at }],
      halfRestored: [],
    }),
  );
  setSystemTime(new Date("2026-01-05T03:40:00Z"));
  const report = await service().report();
  expect(report.vms[0]).toMatchObject({
    name: "dev",
    goodAt: at,
    nextAt: "2026-01-05T03:30:00.000Z",
  });
});

test("the fake backups don't claim VM copies for another disk or copy place", async () => {
  setSystemTime(new Date("2026-01-05T03:00:00Z"));
  let toml = machineToml;
  const backups = fakeBackups({
    root: folder,
    store: join(folder, "copies"),
    files: async () => ({ machineToml: toml }),
    engine: {
      list: async () => [],
      restoreData: async () => {
        throw new Error("No app is restored here.");
      },
    },
  });
  await backups.copyVm("dev");
  const copied = (await backups.report()).vms[0]!;
  expect(copied.goodAt).toBeString();
  setSystemTime(new Date("2026-01-05T03:40:00Z"));
  toml = machineToml.replace(
    'disk = "tank/vms/dev"',
    'disk = "tank/vms/other"',
  );
  const movedDisk = (await backups.report()).vms[0]!;
  expect(movedDisk).not.toHaveProperty("goodAt");
  expect(movedDisk.nextAt).toBe("2026-01-06T03:30:00.000Z");
  await expect(backups.listVmCopies("dev")).rejects.toThrow(
    "isn't a copy of tank/vms/other",
  );
  toml = machineToml.replace('to = "vault/vms"', 'to = "vault/other"');
  const movedPlace = (await backups.report()).vms[0]!;
  expect(movedPlace).not.toHaveProperty("goodAt");
  expect(movedPlace.nextAt).toBe("2026-01-06T03:30:00.000Z");
  toml = machineToml;
  expect((await backups.report()).vms[0]).toMatchObject({
    goodAt: copied.goodAt,
    nextAt: "2026-01-05T03:30:00.000Z",
  });
});
