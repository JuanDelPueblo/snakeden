import { expect, test } from "bun:test";
import type { App, Machine, MachineLoad, Vm } from "@/core/types.ts";
import { busyOf } from "@/web/busy.ts";

const machine: Machine = {
  ...{ id: "home", name: "Home", online: true, capabilities: [] },
  tellsLoad: true,
};
const apps = [
  { id: "home/wiki", machineId: "home", state: "running" },
  { id: "home/off", machineId: "home", state: "stopped" },
  { id: "shed/other", machineId: "shed", state: "running" },
] as App[];
const vms = [{ id: "home/dev", machineId: "home", state: "running" }] as Vm[];
const load: MachineLoad = {
  ...{ machineId: "home", threads: 4, cores: 1 },
  memory: { usedBytes: 1, totalBytes: 2 },
  ...{ apps: [], vms: [] },
};

test("a machine whose numbers are on their way has room for them", () => {
  const busy = busyOf(machine, undefined, { apps, vms });
  expect(busy).toMatchObject({
    isPending: true,
    apps: [{ id: "home/wiki" }],
    vms: [{ id: "home/dev" }],
  });
  expect(busyOf(machine, load, { apps, vms })).toEqual({
    ...(load as Required<MachineLoad>),
    isPending: false,
  });
});

test("a machine that is offline or never tells it has none", () => {
  const offline = { ...machine, online: false };
  expect(busyOf(offline, load, { apps, vms })).toBeUndefined();
  const { tellsLoad: _, ...old } = machine;
  expect(busyOf(old, undefined, { apps, vms })).toBeUndefined();
  // An older agent only knows its apps.
  const onlyApps = { machineId: "home", apps: [], vms: [] };
  expect(busyOf(old, onlyApps, { apps, vms })).toBeUndefined();
});
