import { PastHour } from "../../agent/past-usage.ts";
import { hearPast, loadOf, loadsOf, noteNow, withParts } from "./report.ts";
import { afterEach, beforeEach, expect, test } from "bun:test";
import type { OwnState, Report } from "../../agent/protocol.ts";
import type { Pool } from "../../core/types.ts";
import { alertsOf } from "./alerts.ts";
import {
  agentOf,
  bootA,
  bootB,
  joinDen,
  reportOf,
  testDen,
  type TestDen,
  until,
  untilState,
} from "./fake-agent.ts";

const own = (change: Partial<OwnState> = {}): OwnState => ({
  ...{ now: new Date().toISOString(), missingPools: [], shares: [] },
  ...{ exports: [], snapshots: [], vms: [], news: [], ...change },
});
const vm = (change: Partial<OwnState["vms"][number]> = {}) => ({
  ...{ name: "dev", cpus: 2, memory: 2048, autostart: true },
  ...{ state: "running" as const, ...change },
});

let den: TestDen;
beforeEach(() => (den = testDen()));
afterEach(() => den.stop());

test("what a machine says about itself belongs to it, whatever it names", async () => {
  const cloud = await joinDen(den);
  const agent = await agentOf(den, cloud);
  const share = {
    ...{ path: "/mnt/a", users: ["sam"], isWritable: true },
    name: "../home-server/Photos",
  };
  const state = own({ shares: [share, share], vms: [vm(), vm()] });
  agent.send({ type: "machine", machine: state });
  await untilState(den, ({ vms }) => vms.length > 0);
  const { shares, vms, machines } = den.den.state.read();
  expect(shares.map(({ id, machineId }) => [id, machineId])).toEqual([
    ["cloud-server/share ../home-server/Photos", "cloud-server"],
  ]);
  expect(vms).toHaveLength(1);
  expect(machines[0]!.capabilities).toEqual(["storage", "vms"]);
});

test("a VM is changed by the machine that has it, and asks for nothing else", async () => {
  const cloud = await joinDen(den);
  const agent = await agentOf(den, cloud);
  agent.send({ type: "machine", machine: own({ vms: [vm()] }) });
  await untilState(den, ({ vms }) => vms.length > 0);
  const { driver } = den.den.state.find("vms", "cloud-server/dev")!;
  const steps: string[] = [];
  const done = driver.changeVm("cloud-server/dev", "restart", {
    step: (title) => void steps.push(title),
  });
  const request = await agent.request();
  expect(request.request).toEqual({
    ...{ kind: "control-vm", vm: "dev", action: "restart" },
  });
  agent.job(request, { status: "running", step: "Shutting down dev" });
  agent.job(request, { status: "running", step: "Starting dev" });
  agent.job(request, { status: "succeeded" });
  await done;
  expect(steps).toEqual(["Shutting down", "Starting"]);
  await expect(
    driver.changeVm("cloud-server/other", "start", { step() {} }),
  ).rejects.toThrow("doesn't exist");
});

test("what was said before a restart counts only until the machine speaks", async () => {
  const cloud = await joinDen(den);
  const first = await agentOf(den, cloud);
  first.send({ type: "machine", machine: own({ vms: [vm()] }) });
  await untilState(den, ({ vms }) => vms[0]?.state === "running");
  await first.leave();

  const second = await agentOf(den, cloud, { bootId: bootB });
  await untilState(den, ({ vms }) => vms[0]?.state === "unknown");
  await second.leave();
  // It can also say it before its first report.
  const third = await agentOf(den, cloud, { bootId: bootB });
  third.send({ type: "machine", machine: own({ vms: [vm()] }) });
  await untilState(den, ({ vms }) => vms[0]?.state === "running");
  third.tell({ bootId: bootB });
  await until(() => den.den.state.read().vms[0]?.state === "running");
});

const pool = (change: Partial<Pool> = {}): Pool => ({
  ...{ id: "home/tank", machineId: "home", name: "tank" },
  ...{ condition: "healthy", toleratesFailures: 1, disks: [], contents: [] },
  usage: { usedBytes: 50, totalBytes: 100 },
  ...change,
});

function alertsFor(
  state: Partial<OwnState>,
  {
    pools = [pool()],
    report = {},
  }: { pools?: Pool[]; report?: Partial<Report> } = {},
) {
  const find = alertsOf("agent:home", { id: "home", name: "Home server" });
  const machine = reportOf({ bootId: bootA, ...report });
  return find(machine, pools, false, [], own(state));
}
const titles = (...given: Parameters<typeof alertsFor>) =>
  alertsFor(...given).map(({ title }) => title);

test("one alert for each reason why shares are off", () => {
  const share = (name: string, path: string, problem?: string) => ({
    ...{ name, path, users: [], isWritable: true, problem },
  });
  const locked = "The folder tank/private is locked.";
  const shares = [
    share("A", "/mnt/tank/private/a", locked),
    share("B", "/mnt/tank/private/b", locked),
    share("C", "/mnt/tank/c", "The folder /mnt/tank/c doesn't exist."),
    share("D", "/mnt/tank/d"),
    share("E", "/mnt/usb/e", "The pool usb isn't open."),
  ];
  expect(titles({ shares, missingPools: ["usb"] })).toEqual([
    "2 shares on Home server are off",
    "Share C on Home server is off",
  ]);
});

test("bad news counts for a day, unless it's over or known already", () => {
  const news = (
    name: string,
    minutes: number,
    more: Partial<OwnState["news"][number]> = {},
  ) => ({
    ...{ at: new Date(Date.now() - minutes * 60_000).toISOString(), name },
    ...{ about: "pool" as const, text: "sdb was taken out", isUrgent: true },
    ...more,
  });
  const good = {
    text: "sdb works again",
    isUrgent: false,
    isGood: true,
  } as const;
  const text = "Failed its own test";
  expect(alertsFor({ news: [news("tank", 5)] })).toMatchObject([
    {
      level: "critical",
      poolId: "home/tank",
      title: "Pool tank on Home server: sdb was taken out",
    },
  ]);
  expect(titles({ news: [news("tank", 25 * 60)] })).toEqual([]);
  expect(titles({ news: [news("tank", 1, good), news("tank", 5)] })).toEqual(
    [],
  );
  expect(
    titles({ news: [news("tank", 1), news("tank", 5, good)] }),
  ).toHaveLength(1);
  const degraded = pool({ condition: "degraded", problem: "Disk sdb is gone" });
  expect(titles({ news: [news("tank", 5)] }, { pools: [degraded] })).toEqual([
    "Disk sdb is gone",
  ]);
  expect(titles({ news: [news("sda", 5, { about: "disk", text })] })).toEqual([
    "Disk sda in Home server failed its own test",
  ]);
});

test("a pool says early that it gets full, and doesn't change its mind at once", () => {
  const find = alertsOf("agent:home", { id: "home", name: "Home server" });
  const levelAt = (usedBytes: number) =>
    find(
      reportOf(),
      [pool({ usage: { usedBytes, totalBytes: 100 } })],
      false,
      [],
      own(),
    )[0]?.level;
  expect([89, 91, 89, 97, 95, 93, 87].map(levelAt)).toEqual([
    ...[undefined, "warning", "warning", "critical", "critical"],
    ...["warning", undefined],
  ] as never);
});

test("the end of a token that only a machine has is shown and told", async () => {
  const cloud = await joinDen(den);
  const agent = await agentOf(den, cloud);
  const endsAt = new Date(Date.now() + 5 * 86_400_000).toISOString();
  const tokens = [{ name: "REGISTRY_PASSWORD_GHCR_IO", endsAt }];
  agent.send({ type: "machine", machine: own({ tokens }) });
  await untilState(den, ({ alerts }) => alerts.length > 0);
  const { alerts, connections } = den.den.state.read();
  expect(alerts[0]).toMatchObject({
    ...{ level: "warning", machineId: "cloud-server" },
    title: expect.stringMatching(
      /^REGISTRY_PASSWORD_GHCR_IO of Cloud server ends on \d+ \w+ \d{4}$/,
    ),
    text: expect.stringContaining("next to cloud-server/machine.toml"),
  });
  expect(connections.flatMap(({ tokens }) => tokens ?? [])).toEqual(tokens);
});

test("tells how busy a machine is, also with an agent that only knows its apps", () => {
  const apps = [{ app: "wiki", cores: 0.5, memoryBytes: 1e8 }];
  const wiki = { id: "shed/wiki", cores: 0.5, memoryBytes: 1e8 };
  expect(loadOf("shed", { apps })).toEqual({
    ...{ machineId: "shed", apps: [wiki], vms: [] },
  });
  const memory = { usedBytes: 3e9, totalBytes: 2e9 };
  const machine = { threads: 4, cores: 1, memory };
  const vms = [{ vm: "dev", memoryBytes: 1e9 }];
  expect(loadOf("shed", { machine, apps, vms })).toEqual({
    ...{ machineId: "shed", threads: 4, cores: 1, apps: [wiki] },
    memory: { usedBytes: 2e9, totalBytes: 2e9 },
    vms: [{ id: "shed/dev", memoryBytes: 1e9 }],
  });
});

test("the last hour stays over a restart of the machine, with a gap", () => {
  const past = new PastHour();
  const minute = Math.floor(Date.now() / 60_000);
  const minutesAgo = (minutes: number) =>
    // The clock of this machine is a day late.
    new Date((minute - minutes) * 60_000 - 86_400_000).toISOString();
  const now = new Date(Date.now() - 86_400_000).toISOString();
  const lists = (...shares: (number | null)[]) => ({
    ...{ processor: shares, memory: shares },
  });
  hearPast(past, {
    ...{ now, endedAt: minutesAgo(5), ...lists(0.1, null, 0.2) },
    peaks: lists(0.1, null, 0.7),
  });
  hearPast(past, {
    ...{ now, endedAt: minutesAgo(1), ...lists(0.9), peaks: lists(0.9) },
  });
  const shares = lists(0.1, null, 0.2, null, null, null, 0.9);
  const pastOf = () => loadsOf("shed", { usage: undefined, past }).pastLoads;
  expect(pastOf()).toEqual([
    { machineId: "shed", ...shares, highest: { processor: 0.9, memory: 0.9 } },
  ]);
  // A moment counts before its minute is over, and stays when the machine is calm again.
  const usage = (cores: number) => ({
    machine: { threads: 4, cores, memory: { usedBytes: 1, totalBytes: 2 } },
    apps: [],
  });
  noteNow(past, usage(3.8));
  noteNow(past, usage(0.1));
  expect(pastOf()).toEqual([
    { machineId: "shed", ...shares, highest: { processor: 0.95, memory: 0.9 } },
  ]);
});

test("says what apps and VMs take of a file system", () => {
  const usage = { usedBytes: 100e9, totalBytes: 500e9 };
  const disks = [
    { path: "/", usage },
    { path: "/srv", usage },
  ];
  const apps = [{ data: { bytes: 30e9 } }, {}, { data: { bytes: 5e9 } }];
  const vms = [
    { disk: "/srv/vms/dev.raw", fileBytes: 20e9 },
    { disk: "tank/vms/web" },
  ];
  const parts = (...given: unknown[]) =>
    withParts(
      disks,
      ...(given as [Parameters<typeof withParts>[1], undefined]),
    );
  expect(parts(apps, vms)).toEqual([
    { path: "/", usage, appBytes: 35e9 },
    { path: "/srv", usage, vmBytes: 20e9 },
  ]);
  // Copies of the same files can take less than all of them together.
  const large = [{ data: { bytes: 90e9 } }, { data: { bytes: 90e9 } }];
  const own = [{ disk: "/vms/dev.raw", fileBytes: 20e9 }];
  expect(parts(large, own)[0]).toEqual({
    ...{ path: "/", usage, appBytes: 100e9, vmBytes: 0 },
  });
  expect(parts([{}], undefined)).toEqual(disks);
  // Whatever an app takes that hasn't been counted yet isn't the system.
  const [main] = parts([...apps, { deployed: {} }], undefined);
  expect(main).toEqual({ ...disks[0]!, appBytes: 35e9, isUncounted: true });
});
