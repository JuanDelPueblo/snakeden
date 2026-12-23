import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UsageReader } from "./usage.ts";

const GiB = 2 ** 30;
const kib = (bytes: number) => bytes / 1024;
const id = "c".repeat(64);
const mac = "02:00:00:12:34:56";
const tap = "/sys/class/net/tap0a1b2c3d/statistics";
const group = `/sys/fs/cgroup/system.slice/docker-${id}.scope`;

let files: Record<string, string>;
let now: number;
/** What Docker and Incus were asked. */
let asked: string[];
let stop = async () => {};
afterEach(() => stop());

/** Lets time pass, with the processor time that each part has used in it. */
function pass(seconds: number, busy: { all: number; app: number; vm: number }) {
  now += seconds * 1000;
  used.all += busy.all;
  used.app += busy.app;
  used.vm += busy.vm;
  write();
}
const used = { all: 0, app: 0, vm: 0 };
function write() {
  // The 7000 that others have taken, and the idle time, don't count.
  files["/proc/stat"] =
    `cpu  ${used.all * 50} ${used.all * 10} ${used.all * 30} 99999 888 ${used.all * 5} ${used.all * 5} 7000 ${used.all * 20} 0\n` +
    [0, 1, 2, 3].map((n) => `cpu${n} 1 2 3 4 5 6 7 8 9 0\n`).join("") +
    "intr 1 2 3\n";
  files[`${group}/cpu.stat`] =
    `usage_usec ${used.app * 1e6}\nuser_usec 1\nsystem_usec 2\n`;
  files["/proc/77/stat"] =
    `77 (qemu (kvm) x) S 1 ${"0 ".repeat(9)}${used.vm * 60} ${used.vm * 40} 0 0 20 0 9 0 5555 1 2`;
}

function start({
  arc = true,
  apps = ["wiki"],
  vms = ["dev"],
  containers = 1,
} = {}) {
  now = 1_000_000;
  asked = [];
  Object.assign(used, { all: 100, app: 10, vm: 20 });
  files = {
    "/proc/meminfo": `MemTotal:       ${kib(32 * GiB)} kB\nMemFree:  1 kB\nMemAvailable:   ${kib(10 * GiB)} kB\nSReclaimable: ${kib(3 * GiB)} kB\n`,
    ...(arc && {
      "/proc/spl/kstat/zfs/arcstats": `9 1 0x01 147\nname                            type data\nc_min                           4    ${GiB}\nsize                            4    ${13 * GiB}\nmfu_size                        4    5\n`,
      "/proc/spl/kstat/zfs/abdstats": `7 1 0x01 21\nname                            type data\nlinear_data_size                4    7\nscatter_data_size               4    ${13 * GiB}\n`,
    }),
    "/proc/42/cgroup": `0::/system.slice/docker-${id}.scope/init.scope\n`,
    [`${group}/memory.current`]: `${3 * GiB}\n`,
    [`${group}/memory.stat`]: `anon 5\ninactive_file ${GiB / 2}\nactive_file ${GiB / 4}\nslab_reclaimable ${GiB / 4}\nslab 7\n`,
    "/proc/77/status": `VmRSS: 9 kB\nRssAnon:  ${kib(GiB)} kB\nRssFile:  999 kB\nRssShmem: ${kib(2 * GiB)} kB\nHugetlbPages: 0 kB\n`,
    [`${tap}/rx_bytes`]: "1000\n",
    [`${tap}/tx_bytes`]: "5000\n",
  };
  write();
  // More of the same app that use as much as the first one.
  const others = Array.from({ length: containers - 1 }, (_, i) =>
    String(i).padStart(64, "0"),
  );
  for (const [i, one] of others.entries()) {
    files[`/proc/${1000 + i}/cgroup`] = `0::/other/${one}\n`;
  }
  const folder = mkdtempSync(join(tmpdir(), "usage-"));
  const incusSocket = join(folder, "incus");
  const server = Bun.serve({
    unix: incusSocket,
    fetch(request) {
      const { pathname } = new URL(request.url);
      asked.push(pathname);
      const instance = {
        config: { "volatile.lan.host_name": "tap0a1b2c3d" },
        devices: { lan: { type: "nic", parent: "br0", hwaddr: mac } },
      };
      const metadata = pathname.endsWith("/state") ? { pid: 77 } : instance;
      return Response.json({ type: "sync", metadata });
    },
  });
  stop = async () => {
    await server.stop(true);
    rmSync(folder, { recursive: true });
  };
  return new UsageReader({
    docker: {
      listRunning: async () => [
        { id, project: "wiki" },
        ...others.map((one) => ({ id: one, project: "wiki" })),
        { id: "other", project: "somebody-elses" },
      ],
      async pidOf(one) {
        asked.push(one);
        return one === id ? 42 : 1000 + others.indexOf(one);
      },
    },
    ...{ apps: () => apps, vms: () => vms, incusSocket, firstLookMs: 0 },
    now: () => now,
    async readText(path) {
      const text = files[path.replace(/^\/sys\/fs\/cgroup\/other\/\d+/, group)];
      if (text === undefined) throw new Error(`There is no ${path}.`);
      return text;
    },
  });
}
const megabytes = (bytes: number) => Math.round(bytes / 1e6) * 1e6;

test("tells how busy the machine is, and how much of that each app and VM is", async () => {
  const reader = start();
  await reader.read();
  pass(10, { all: 25, app: 5, vm: 12 });
  expect(await reader.read()).toEqual({
    machine: {
      threads: 4,
      cores: 2.5,
      // The cache of ZFS is free, but for the least that it keeps.
      memory: { usedBytes: megabytes(10 * GiB), totalBytes: 32 * GiB },
    },
    apps: [{ app: "wiki", cores: 0.5, memoryBytes: megabytes(2 * GiB) }],
    vms: [
      {
        ...{ vm: "dev", cores: 1.2, memoryBytes: megabytes(3 * GiB) },
        // What the machine sends into the cable is what the VM receives.
        cards: [
          {
            ...{ mac, received: 5000, sent: 1000 },
            ...{ receivedPerSecond: 0, sentPerSecond: 0 },
          },
        ],
      },
    ],
  });
  // Neither is asked again for what stays the same, nor about what isn't an app of this machine.
  expect(asked.toSorted()).toEqual([
    ...["/1.0/instances/dev", "/1.0/instances/dev/state", id],
  ]);
});

test("the speed of a network card is over the time between two looks", async () => {
  const reader = start();
  const look = async (seconds: number, received: number, sent: number) => {
    pass(seconds, { all: 1, app: 0, vm: 0 });
    files[`${tap}/tx_bytes`] = `${received}\n`;
    files[`${tap}/rx_bytes`] = `${sent}\n`;
    return (await reader.read()).vms![0]!.cards![0];
  };
  const [first] = (await reader.read()).vms!;
  expect(first!.cards).toEqual([{ mac, received: 5000, sent: 1000 }]);
  expect(await look(10, 1_005_000, 1000)).toEqual({
    ...{ mac, received: 1_005_000, sent: 1000 },
    ...{ receivedPerSecond: 100_000, sentPerSecond: 0 },
  });
  // A machine that was too busy to look for a while doesn't make it faster.
  expect((await look(20, 3_005_000, 1000))!.receivedPerSecond).toBe(100_000);
  // After a long break, nobody knows how fast it is now.
  expect(await look(3600, 9_005_000, 1000)).not.toHaveProperty(
    "receivedPerSecond",
  );
});

test("what Linux counts as free already isn't taken off twice", async () => {
  const reader = start();
  const buffers = "/proc/spl/kstat/zfs/abdstats";
  const usedWith = async (large: number, inLists: number) => {
    files[buffers] = `scatter_data_size 4 ${large * GiB}\n`;
    files["/proc/meminfo"] = files["/proc/meminfo"]!.replace(
      /SReclaimable: .*/,
      `SReclaimable: ${kib(inLists * GiB)} kB`,
    );
    return (await reader.read()).machine!.memory.usedBytes;
  };
  // 8 of the 13 GB are what ZFS knows about many small files. Linux can count them as free, or not.
  expect(await usedWith(5, 9)).toBe(megabytes(18 * GiB));
  expect(await usedWith(5, 0)).toBe(megabytes(10 * GiB));
  expect(await usedWith(5, 2)).toBe(megabytes(12 * GiB));
  // Rather too much than too little when nobody can tell how much is small.
  delete files[buffers];
  expect((await reader.read()).machine!.memory.usedBytes).toBe(
    megabytes(12 * GiB),
  );
});

test("many small containers don't become nothing", async () => {
  const reader = start({ containers: 60 });
  await reader.read();
  pass(10, { all: 3, app: 0.04, vm: 0 });
  const { machine, apps } = await reader.read();
  expect(apps[0]!.cores).toBe(0.24);
  expect(machine!.cores).toBe(0.3);
});

test("a machine without ZFS counts all that isn't available", async () => {
  const { machine } = await start({ arc: false }).read();
  expect(machine!.memory.usedBytes).toBe(megabytes(22 * GiB));
});

test("the parts never add up to more than the machine", async () => {
  const reader = start();
  await reader.read();
  files["/proc/meminfo"] = files["/proc/meminfo"]!.replace(
    /MemAvailable.*/,
    `MemAvailable: ${kib(19.5 * GiB)} kB`,
  );
  pass(10, { all: 10, app: 5, vm: 12 });
  const { machine, apps, vms = [] } = await reader.read();
  const parts = [...apps, ...vms];
  expect(machine!.cores).toBe(1.7);
  expect(machine!.memory.usedBytes).toBe(
    parts.reduce((sum, one) => sum + one.memoryBytes, 0),
  );
});

test("what stops goes away, and what starts again is found anew", async () => {
  const reader = start();
  await reader.read();
  const gone = { ...files };
  for (const file of Object.keys(files)) {
    if (file.startsWith(group) || file.startsWith("/proc/77/")) {
      delete files[file];
    }
  }
  expect(await reader.read()).toMatchObject({ apps: [], vms: [] });
  files = gone;
  asked = [];
  pass(10, { all: 1, app: 1, vm: 1 });
  // How busy it is isn't known before the second look.
  const [app] = (await reader.read()).apps;
  expect(app).toEqual({ app: "wiki", memoryBytes: megabytes(2 * GiB) });
  // Another process has the number of the VM now.
  files["/proc/77/stat"] = files["/proc/77/stat"]!.replace("5555", "6666");
  await reader.read();
  expect(asked.filter((one) => one.endsWith("/state"))).toHaveLength(2);
});

test("a look after a long time says how it is now, and not on average since then", async () => {
  const reader = start();
  await reader.read();
  pass(3600, { all: 3600, app: 0, vm: 0 });
  expect((await reader.read()).machine!.cores).toBeUndefined();
  pass(10, { all: 1, app: 0, vm: 0 });
  // Somebody who asks in between gets what is known, and the next look stays as long as the others.
  expect((await reader.readOnce()).machine!.cores).toBeUndefined();
  expect((await reader.read()).machine!.cores).toBe(0.1);
});
