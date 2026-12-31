import { describeVersion } from "../../core/system-version.ts";
import {
  newest,
  sampleDiffs,
  updatesOf,
  versionFrom,
  versionOf,
} from "./system.ts";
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
import type { MachineSystem } from "../../core/types.ts";
import { type Homelab, type SampleSystem, setAppState } from "./homelab.ts";
import { machineSample } from "./connections.ts";
import type { Wait } from "./index.ts";

const GB = 1e9;
const minute = 60_000;

/** This one needs help after the first restart of its machine. */
const slowApp = "Frigate";

const anotherUpdate = () =>
  new Problem("Another update has come out. Look at it and try again.", 409);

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
  /** The apps that have stayed away after a restart once. */
  const hasFailed = new Set<string>();
  /** The version that a machine starts with next time. */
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
    let wasOffline = false;
    const report = () => {
      const known = homelab.systems.get(id);
      if (!known) return;
      const isOffline =
        homelab.machines.find((one) => one.id === id)?.online === false;
      if (isOffline !== wasOffline) {
        send({
          connection: isOffline
            ? {
                state: "failed",
                problem: `${name} doesn't answer.`,
                advice: "Restart the machine.",
              }
            : { state: "connected" },
        });
      }
      wasOffline = isOffline;
      send({
        machines: [{ id, system: structuredClone(known.system) }],
        alerts: structuredClone(known.alerts),
      });
    };
    const driver: Driver = {
      id: `sample-system:${id}`,
      name: `Apps and system of ${name}`,
      isMachine: true,
      details: machineSample(wait, {
        name,
        isOffline: () =>
          homelab.machines.find((one) => one.id === id)?.online === false,
      }),
      async run(answer, signal) {
        await wait(600);
        send = answer;
        // It has answered before, so its last values are known.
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
      list.setCanSetUpAgain(id, false);
    } else {
      homelab.machines.push({
        id,
        name,
        online: true,
        capabilities: ["apps"],
        tellsLoad: true,
        startedAt: new Date(Date.now() - 20 * minute).toISOString(),
        missingKey: {
          file: "example/homelab@main:.sops.yaml",
          publicKey: `age1${id.replace(/[^a-z0-9]/g, "").padEnd(58, "q")}`,
          hasOther: false,
        },
      });
      list.add({ id, name });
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
    renewRepoToken() {},
    // The pretend home den does without the rest of this.
    ownMachine: () =>
      homelab.apps.find(({ name }) => name === "SnakeDen")?.machineId,
    trusted: () => [],
    trustHome() {},
    whenRemoved() {},
    follow() {},

    start(started, signal) {
      den = started;
      isStopping = () => signal.aborted;
      for (const id of homelab.systems.keys()) follow(id, list.find(id)!.name);
    },

    invite(machine) {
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
      const script = `${den}/agent/install.sh`;
      invited.set(id, key);
      void wait(6000).then(() => {
        if (invited.get(id) !== key || isStopping()) return;
        invited.delete(id);
        join(id, name);
      });
      return {
        machineId: id,
        name,
        command: `curl -fsSL ${script} | sh -s -- ${den} ${key}`,
        expiresAt: new Date(Date.now() + 30 * minute).toISOString(),
      };
    },

    async findUpdates(id) {
      const { system } = find(id);
      await wait(1500);
      system.updates = {
        ...system.updates,
        checkedAt: now(),
        problem: undefined,
      };
      running.get(id)?.report();
    },

    async downloadUpdate(id, seen, progress) {
      const { system } = find(id);
      progress.step("Looking for updates");
      await wait(1000);
      const { available } = system.updates ?? {};
      if (available?.id !== seen) throw anotherUpdate();
      progress.step("Downloading the new version");
      await wait(4000);
      available.isDownloaded = true;
      delete available.problem;
      running.get(id)?.report();
    },

    async restart(id, seen, apps, progress, update) {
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
      if (update) {
        const { available } = system.updates ?? {};
        if (available?.id !== update) throw anotherUpdate();
        progress.step("Getting the new version ready");
        await wait(1500);
        nextStart.set(id, versionOf(available.to));
      }
      progress.step("Waiting until it's back");
      await wait(1500);
      machine.online = false;
      for (const app of up) setAppState(app, "unknown");
      publish();
      await wait(4000);

      machine.online = true;
      delete machine.offlineSince;
      machine.startedAt = now();
      system.bootId = crypto.randomUUID();
      delete system.restartNeededSince;
      const next = nextStart.get(id);
      if (next) {
        system.previous = known.version;
        known.version = next;
        nextStart.delete(id);
        const { pausedAt } = system.updates ?? {};
        system.updates = updatesOf(next.name, now(), {
          ...(pausedAt && { pausedAt }),
          available: { since: now() },
        });
      }
      known.alerts = known.alerts.filter(
        ({ id }) => !/\/(restart|updates\/)/.test(id),
      );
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
      leaveFor(id, previous);
    },

    async switchTo(id, version, progress) {
      progress.step(`Looking for the version of ${describeVersion(version)}`);
      await wait(1000);
      progress.step(`Downloading the version of ${describeVersion(version)}`);
      await wait(3000);
      leaveFor(id, versionOf(version));
    },

    async installUpdates(id, seen, progress) {
      const { system } = find(id);
      const { debian } = system.updates ?? {};
      if (debian?.id !== seen) throw anotherUpdate();
      progress.step("Downloading packages");
      await wait(2000);
      progress.step("Installing packages");
      await wait(3000);
      system.updates = {
        checkedAt: now(),
        debian: { id: "installed", waiting: [], count: 0, canInstall: true },
      };
      running.get(id)?.report();
    },

    async resumeUpdates(id, progress) {
      const { system, known } = find(id);
      progress.step("Downloading the newest version");
      await wait(3000);
      nextStart.set(id, versionOf(newest()));
      system.updates = updatesOf(known.version.name, now());
      delete system.updates.available;
      system.restartNeededSince ??= now();
      running.get(id)?.report();
    },

    async showFile(_, file) {
      await wait(400);
      return sampleDiffs[file] ?? "";
    },

    async updateAgent(id, progress) {
      const { system } = find(id);
      await download(progress);
      delete system.agentUpdate;
      running.get(id)?.report();
    },

    async remove(id, progress) {
      const { name } = list.find(id)!;
      progress.step(`Asking ${name} to remove SnakeDen's program`);
      await wait(1500);
      progress.step("Taking it off the list");
      takeOut(id);
    },

    expel: takeOut,
  };

  /** The machine starts with an older version next time, and stays there. */
  function leaveFor(id: string, next: { id: string; name: string }) {
    const { system } = find(id);
    nextStart.set(id, next);
    system.updates = { ...system.updates, pausedAt: now() };
    system.restartNeededSince ??= now();
    running.get(id)?.report();
  }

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

/** What a machine has that has just joined. */
function newSystem(): SampleSystem {
  return {
    version: versionOf(versionFrom(9)),
    alerts: [],
    system: {
      name: "AlmaLinux 10.3",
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
        {
          path: "/",
          fsType: "xfs",
          device: "nvme0n1p3",
          diskIds: ["disk-1"],
          usage: { usedBytes: 6 * GB, totalBytes: 250 * GB },
        },
      ],
      updates: updatesOf(versionFrom(9), now(), {
        available: { since: now() },
      }),
      changedFiles: { files: [] },
    },
  };
}
