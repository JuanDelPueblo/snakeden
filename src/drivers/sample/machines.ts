import type { Den } from "../../core/den.ts";
import { restartedWithout } from "../../core/change-words.ts";
import {
  type Driver,
  PartlyDone,
  Problem,
  type Progress,
  type Report,
} from "../../core/drivers.ts";
import { isUp, type MachineCare } from "../../core/machine-care.ts";
import { type MachineList, machineIdOf } from "../../core/machine-list.ts";
import type { MachineSystem, SystemUpdates } from "../../core/types.ts";
import { type Homelab, type SampleSystem, setAppState } from "./homelab.ts";
import type { Wait } from "./index.ts";

const GB = 1e9;
const GiB = 2 ** 30;
const minute = 60_000;

/** This one needs help after the first restart of its machine. */
const slowApp = "Frigate";

const now = () => new Date().toISOString();

/** Looks after the pretend machines. `publish` reports their apps and whether they are online. */
export function sampleCare(
  homelab: Homelab,
  list: MachineList,
  publish: () => void,
  wait: Wait,
): MachineCare {
  let den: Den;
  let isStopping = () => false;
  /** What reports and takes out the system of a machine. */
  const running = new Map<string, { report: () => void; stop: () => void }>();
  /** The newest invitation for each machine. */
  const invited = new Map<string, string>();
  /** Where another program was in the way once. It is gone at the next try. */
  const hasFailed = new Set<string>();
  /** What a machine with a system image starts with next time. */
  const nextStart = new Map<string, { id: string; name: string }>();

  function find(id: string) {
    const machine = homelab.machines.find((one) => one.id === id);
    const known = homelab.systems.get(id);
    if (!machine || !known) {
      throw new Problem("This machine doesn't exist anymore.", 404);
    }
    return { machine, name: machine.name, known, system: known.system };
  }

  function follow(id: string, name: string) {
    let send: Report = () => {};
    const report = () => {
      const known = homelab.systems.get(id);
      if (!known) return;
      send({
        machines: [{ id, system: structuredClone(known.system) }],
        alerts: structuredClone(known.alerts),
      });
    };
    const driver: Driver = {
      id: `sample-system:${id}`,
      name: `Disks and updates on ${name}`,
      async run(answer, signal) {
        await wait(600);
        send = answer;
        send({ connection: { state: "connected" } });
        while (!signal.aborted) {
          report();
          await wait(2000);
          advanceTests(homelab.systems.get(id)?.system);
        }
      },
    };
    running.set(id, { report, stop: den.addDriver(driver) });
  }

  function join(id: string, name: string) {
    if (list.find(id)) {
      list.update(id, { name, canGetHelper: undefined });
    } else {
      homelab.machines.push({
        id,
        name,
        online: true,
        capabilities: ["apps"],
        cpuUse: 0.05,
        memory: { usedBytes: 1.4 * GiB, totalBytes: 16 * GiB },
        disks: [
          { name: "Disk", usage: { usedBytes: 6 * GB, totalBytes: 250 * GB } },
        ],
        startedAt: new Date(Date.now() - 20 * minute).toISOString(),
      });
      list.add({
        id,
        name,
        system: "debian",
        komodoServer: id,
        joined: true,
      });
    }
    homelab.systems.set(id, newSystem());
    publish();
    follow(id, name);
  }

  function takeOut(id: string) {
    homelab.machines = homelab.machines.filter((one) => one.id !== id);
    homelab.apps = homelab.apps.filter(({ machineId }) => machineId !== id);
    homelab.systems.delete(id);
    running.get(id)?.stop();
    running.delete(id);
    list.remove(id);
    publish();
  }

  return {
    start(started, signal) {
      den = started;
      isStopping = () => signal.aborted;
      for (const id of homelab.systems.keys()) follow(id, list.find(id)!.name);
    },

    async invite(machine) {
      const known = "id" in machine ? list.find(machine.id) : undefined;
      const name = "id" in machine ? known!.name : machine.name;
      const id = known?.id ?? machineIdOf(name);
      const other = known ? undefined : list.find(id);
      if (other) {
        throw new Problem(
          `Another machine is already called ${name}. Choose another name.`,
          409,
        );
      }
      const random = () =>
        Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString(
          "base64url",
        );
      const key = `${random()}.${random()}`;
      const den = "https://den.example.com";
      const script = `${den}/helper/install.sh`;
      invited.set(id, key);
      void wait(6000).then(() => {
        if (invited.get(id) !== key || isStopping()) return;
        invited.delete(id);
        join(id, name);
      });
      return {
        machineId: id,
        name,
        command: `(curl -fsSL ${script} || wget -qO- ${script}) | sh -s -- ${den} ${key}`,
        expiresAt: new Date(Date.now() + 30 * minute).toISOString(),
      };
    },

    async findUpdates(id) {
      const { system } = find(id);
      await wait(1500);
      system.updates = {
        ...(system.updates ?? noUpdates()),
        checkedAt: now(),
        problem: undefined,
      };
      running.get(id)?.report();
    },

    async installUpdates(id, seen, progress) {
      const { system, name } = find(id);
      progress.step("Looking for updates");
      await wait(1000);
      const { updates } = system;
      if (updates?.id !== seen) {
        throw new Problem(
          "There are other updates by now. Look at them and try again.",
          409,
        );
      }
      if (system.isImage) {
        progress.step("Downloading the new version");
        await wait(4000);
        const [image] = updates.items;
        nextStart.set(id, { id: image!.to!, name: image!.to! });
      } else {
        if (!hasFailed.has(id)) {
          hasFailed.add(id);
          throw new Problem(
            `Another program is installing something on ${name}. Wait a few minutes and try again.`,
          );
        }
        progress.step(`Installing ${updates.count} updates`);
        await wait(4000);
      }
      system.updates = noUpdates();
      system.restartNeededSince ??= now();
      running.get(id)?.report();
    },

    async restart(id, seen, apps, progress) {
      const { machine, name, known, system } = find(id);
      if (system.bootId !== seen) {
        throw new Problem(
          `${name} has restarted since you looked. Look at it and try again.`,
          409,
        );
      }
      const own = homelab.apps.filter(({ machineId }) => machineId === id);
      const up = own.filter(isUp);
      const names = new Set(apps);
      if (up.length !== names.size || !up.every((app) => names.has(app.id))) {
        throw new Problem(
          `Other apps run on ${name} by now. Look at them and try again.`,
          409,
        );
      }
      progress.step("Waiting until it's back");
      await wait(1500);
      machine.online = false;
      for (const app of up) setAppState(app, "unknown");
      publish();
      await wait(4000);

      machine.online = true;
      machine.startedAt = now();
      system.bootId = crypto.randomUUID();
      delete system.restartNeededSince;
      const next = nextStart.get(id);
      if (next) {
        system.previous = known.version;
        known.version = next;
        nextStart.delete(id);
      }
      known.alerts = known.alerts.filter((one) => !one.id.includes("/restart"));
      for (const app of up) setAppState(app, "starting");
      publish();
      running.get(id)?.report();
      if (up.length === 0) return;

      progress.step("Waiting until the apps run again");
      await wait(2500);
      const missing = up.find((app) => app.name === slowApp);
      const isMissing = missing && !hasFailed.has(missing.id);
      if (isMissing) hasFailed.add(missing.id);
      for (const app of up) {
        setAppState(app, isMissing && app === missing ? "stopped" : "running");
      }
      publish();
      if (isMissing) {
        throw new PartlyDone(
          restartedWithout(name, [missing.name]),
          "Open the app to see why.",
        );
      }
    },

    async testDisk(id, diskId, length) {
      const { system } = find(id);
      await wait(500);
      const disk = system.disks.find((one) => one.id === diskId);
      if (!disk) throw new Problem("This disk isn't there anymore.", 404);
      disk.selfTest = { length, progress: 0 };
      running.get(id)?.report();
    },

    async goBack(id, seen, progress) {
      const { system } = find(id);
      const { previous } = system;
      if (previous?.id !== seen) {
        throw new Problem(
          "The previous system is another one by now. Look at it and try again.",
          409,
        );
      }
      progress.step("Getting the previous system ready");
      await wait(2500);
      nextStart.set(id, previous);
      system.restartNeededSince ??= now();
      running.get(id)?.report();
    },

    async updateHelper(id, progress) {
      const { system } = find(id);
      await download(progress);
      delete system.helperUpdate;
      running.get(id)?.report();
    },

    async remove(id, progress) {
      const { name } = list.find(id)!;
      progress.step(`Asking ${name} to remove SnakeDen's program`);
      await wait(1500);
      progress.step("Taking it off the list");
      takeOut(id);
    },

    async expel(id) {
      await wait(300);
      takeOut(id);
      return undefined;
    },
  };

  async function download(progress: Progress) {
    progress.step("Downloading the new version");
    await wait(2000);
    progress.step("Waiting for the new version to connect");
    await wait(1500);
  }
}

/** A short test takes some seconds here, and a long one some minutes. */
function advanceTests(system: MachineSystem | undefined): void {
  for (const disk of system?.disks ?? []) {
    const { selfTest } = disk;
    if (selfTest?.progress === undefined) continue;
    const { length, progress } = selfTest;
    const next = progress + (length === "short" ? 0.2 : 0.005);
    disk.selfTest =
      next < 0.999
        ? { length, progress: Number(next.toFixed(3)) }
        : { length, passed: true, at: now() };
  }
}

const noUpdates = (): SystemUpdates => ({
  id: "none",
  checkedAt: now(),
  count: 0,
  securityCount: 0,
  items: [],
});

/** What a machine has that has just joined. */
function newSystem(): SampleSystem {
  return {
    alerts: [],
    system: {
      name: "Debian GNU/Linux 13 (trixie)",
      bootId: crypto.randomUUID(),
      disks: [
        {
          id: "disk-1",
          name: "nvme0n1",
          model: "Samsung SSD 980",
          serial: "S64DNX0T100001A",
          sizeBytes: 250 * GB,
          kind: "ssd",
          condition: "healthy",
          temperatureC: 39,
          hoursOn: 7300,
          canTest: true,
        },
      ],
      fileSystems: [
        { path: "/", usage: { usedBytes: 6 * GB, totalBytes: 250 * GB } },
      ],
      updates: {
        id: "first",
        checkedAt: now(),
        count: 2,
        securityCount: 1,
        items: [
          {
            name: "openssl",
            from: "3.5.4-1~deb13u1",
            to: "3.5.4-1~deb13u2",
            security: true,
          },
          { name: "tzdata", from: "2026b-0+deb13u1", to: "2026c-0+deb13u1" },
        ],
      },
    },
  };
}
