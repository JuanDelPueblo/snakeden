import {
  type AppsDriver,
  type DataDriver,
  moreChanges,
  newerChanges,
  Problem,
  type Report,
  type TopicEvent,
  type VmsDriver,
} from "../../core/drivers.ts";
import { MachineList } from "../../core/machine-list.ts";
import type { SampleKind } from "../../core/settings.ts";
import type { AppAction, Machine } from "../../core/types.ts";
import type { Systems } from "../index.ts";
import { dataMethods, poolsWithData, writeData } from "./data.ts";
import { addExamples } from "./examples.ts";
import {
  buildHomelab,
  cleanUpProblem,
  home,
  type Homelab,
  isNeededApp,
  setAppState,
  startsBadly,
  stubbornVm,
  withActions,
  withVmActions,
} from "./homelab.ts";
import { appInstalls, imagesInGit, newImages, writableBy } from "./installs.ts";
import { logLine, newestLine, untilLine } from "./logs.ts";
import { sampleCare } from "./machines.ts";
import { messagesDriver, sampleTopics } from "./messages.ts";
import { updatesDriver } from "./updates.ts";

/** An app with this address runs, but its address never answers. */
const silentHost = "nowhere.example.com";

/**
 * A pretend homelab for development and tests. `pace` stretches or shortens every wait, so that
 * tests don't have to sit through them.
 */
export function sampleHomelab(
  kind: SampleKind,
  pace = 1,
  receive: (event: TopicEvent) => void = () => {},
): Required<Omit<Systems, "door">> {
  const homelab = buildHomelab(kind);
  if (kind === "homelab") addExamples(homelab);
  const wait = (ms: number) => Bun.sleep(ms * pace);
  const machines = new MachineList(
    homelab.machines.map(({ id, name, joined, canGetHelper }) => ({
      id,
      name,
      system: "debian",
      komodoServer: id,
      joined,
      canGetHelper,
    })),
  );
  const apps = appsDriver(homelab, wait);
  return {
    machines,
    care: sampleCare(homelab, machines, apps.publish, wait),
    drivers: [
      apps,
      storageDriver(homelab, wait),
      updatesDriver(homelab, wait),
      ...(kind === "empty" ? [] : [messagesDriver(kind, receive, wait)]),
    ],
    topics: kind === "empty" ? [] : sampleTopics,
    addresses: {
      async ask(url) {
        await wait(700);
        return new URL(url).hostname === silentHost ? undefined : 200;
      },
      patience: { forMs: 5000 * pace, everyMs: 1000 * pace },
    },
  };
}

export type Wait = (ms: number) => Promise<void>;

function appsDriver(
  homelab: Homelab,
  wait: Wait,
): AppsDriver & { publish: () => void } {
  let report: Report = () => {};
  const reportApps = () =>
    report({
      apps: homelab.apps.map((app) => withActions(app, homelab.reported)),
      appFiles: homelab.apps.map((app) => ({
        appId: app.id,
        files: homelab.files.get(app.id)!,
        undeployed:
          homelab.undeployed.get(app.id) ?? newImages(homelab, app.id),
        runs: homelab.runs.get(app.id),
        ...(isNeededApp(app) && { needed: true as const }),
      })),
      alerts: homelab.alerts,
    });
  /** The apps whose next start with new settings works, because the last one didn't. */
  const willWork = new Set<string>();
  const reportAutomations = () =>
    report({ automations: homelab.automations.map((one) => ({ ...one })) });
  const reportConfig = () =>
    report({ configSources: homelab.configSources.map((one) => ({ ...one })) });

  const reportMachines = () =>
    report({
      machines: homelab.machines
        .filter((machine) => machine.online !== null)
        .map(({ capabilities: _, ...machine }) => ({
          ...machine,
          capabilities: ["apps"],
        })),
    });

  function findApp(id: string) {
    const app = homelab.apps.find((one) => one.id === id);
    if (!app) throw new Problem("This app doesn't exist anymore.", 404);
    return app;
  }

  return {
    id: "sample-apps",
    name: "Apps",
    installs: appInstalls(homelab, wait, reportApps),

    publish() {
      reportMachines();
      reportApps();
    },

    async run(send, signal) {
      report = send;
      await wait(400);
      report({
        connection: { state: "connected" },
        // The other driver knows what the storage and the virtual machines add.
        machines: homelab.machines,
        alerts: homelab.alerts,
        bookmarks: homelab.bookmarks,
      });
      homelab.proposalsChanged = reportApps;
      reportApps();
      reportAutomations();
      reportConfig();

      while (!signal.aborted) {
        await wait(2000);
        for (const machine of homelab.machines) drift(machine);
        reportMachines();
      }
    },

    async checkFiles() {
      await wait(300);
      reportApps();
    },

    async changeApp(appId, action, progress, version) {
      const app = findApp(appId);
      const stop = async () => {
        if (homelab.down.has(app.id)) return;
        progress.step("Stopping");
        await wait(1500);
        setAppState(app, "stopped");
        reportApps();
      };
      const start = async () => {
        progress.step("Starting");
        homelab.down.delete(app.id);
        setAppState(app, "starting");
        reportApps();
        await wait(1500);
        progress.step("Waiting until it's healthy");
        await wait(1500);
        writeData(homelab, app.machineId, writableBy(homelab, app.id).folders);
        if (startsBadly(app, action)) {
          setAppState(app, "unhealthy");
          reportApps();
          throw new Problem(
            app.name === "Paperless-ngx"
              ? "Paperless-ngx started, but it can't reach its database. Look at its logs, then stop it and start it again."
              : `${app.name} started, but isn't healthy. Look at its logs.`,
          );
        }
        setAppState(app, "running");
        homelab.alerts = homelab.alerts.filter(
          ({ id }) => !id.endsWith(`/unhealthy/${appId.split("/")[1]}`),
        );
        reportApps();
        report({ alerts: homelab.alerts });
      };

      const run: Record<AppAction, () => Promise<void>> = {
        start,
        stop,
        restart: async () => {
          await stop();
          await start();
        },
        update: async () => {
          if (version?.settings && app.state === "unknown") {
            throw new Problem(`${app.name} can't be updated right now.`, 409);
          }
          const undeployed = homelab.undeployed.get(app.id);
          if (version && undeployed && undeployed.id !== version.undeployed) {
            throw moreChanges(app.name);
          }
          if (version) {
            await version.accept(homelab.runs.get(app.id));
            progress.step(
              version.settings
                ? "Waiting until the new settings arrive"
                : "Waiting until the new version arrives",
            );
            await wait(1500);
          }
          if (!version?.settings || Object.keys(version.images).length > 0) {
            progress.step("Downloading the new version");
            await wait(3000);
          }
          if (version?.settings && app.name === "Uptime Kuma") {
            if (!willWork.delete(app.id)) {
              willWork.add(app.id);
              throw new Problem(
                "Git has the new settings, but Uptime Kuma isn't using them yet. Something else uses the same address. Stop that and try again.",
              );
            }
          }
          app.updateAvailable = false;
          homelab.undeployed.delete(app.id);
          if (app.state !== "stopped") await stop();
          const images = imagesInGit(homelab, app.id);
          for (const service of app.services) {
            service.image = images[service.name] ?? service.image;
          }
          homelab.runs.set(app.id, homelab.commits.at(-1)!);
          reportApps();
          version?.arrived();
          await start();
        },
      };
      await run[action]();
    },

    async *appLogs(appId, lines, signal) {
      const app = findApp(appId);
      const machine = homelab.machines.find(({ id }) => id === app.machineId);
      if (machine?.online === false) {
        throw new Problem(
          `${machine.name} is offline, so its logs can't be loaded. Turn it on and try again.`,
        );
      }
      let index = newestLine();
      yield Array.from({ length: lines }, (_, place) =>
        logLine(app, index - lines + 1 + place),
      );
      while (!signal.aborted && app.state !== "stopped") {
        index += 1;
        await Bun.sleep(Math.max(untilLine(index), 0));
        if (!signal.aborted) yield [logLine(app, index)];
      }
    },

    async runAutomation(automationId, progress) {
      const automation = homelab.automations.find(
        (one) => one.id === automationId,
      );
      if (!automation) {
        throw new Problem("This automation doesn't exist anymore.", 404);
      }
      automation.running = true;
      reportAutomations();
      const fails = automation.id === "clean-up-images";
      progress.step("Getting ready");
      await wait(1000);
      progress.step(automation.name);
      await wait(4000);
      automation.running = false;
      automation.lastRun = {
        at: new Date().toISOString(),
        succeeded: !fails,
        problem: fails ? cleanUpProblem : undefined,
      };
      reportAutomations();
      if (fails) {
        throw new Problem(cleanUpProblem);
      }
    },

    async checkConfig(sourceId) {
      await wait(1200);
      const source = homelab.configSources.find((one) => one.id === sourceId);
      if (source) source.checkedAt = new Date().toISOString();
      reportConfig();
    },

    async applyConfig(sourceId, commit, progress) {
      const source = homelab.configSources.find((one) => one.id === sourceId);
      if (!source) throw new Problem("This config doesn't exist anymore.", 404);
      progress.step("Looking for newer changes");
      await wait(1000);
      if (source.commit?.id !== commit) throw newerChanges();
      source.checkedAt = new Date().toISOString();
      for (const change of [...source.changes]) {
        const verb = { add: "Adding", change: "Changing", remove: "Removing" };
        progress.step(`${verb[change.kind]} ${change.title}`);
        await wait(1500);
        source.changes = source.changes.filter((one) => one !== change);
        reportConfig();
      }
    },
  };
}

function storageDriver(homelab: Homelab, wait: Wait): VmsDriver & DataDriver {
  let report: Report = () => {};
  const reportVms = () => report({ vms: homelab.vms.map(withVmActions) });

  return {
    id: `sample-storage:${home}`,
    name: "Storage on Home server",

    async run(send, signal) {
      report = send;
      await wait(900);
      report({
        connection: { state: "connected" },
        machines: [{ id: home, capabilities: ["storage", "vms"] }],
        alerts: homelab.storageAlerts,
      });
      homelab.dataChanged = () => report({ pools: poolsWithData(homelab) });
      reportVms();
      while (!signal.aborted) {
        for (const disk of homelab.pools.flatMap((pool) => pool.disks)) {
          if (disk.temperatureC === undefined) continue;
          const change = Math.round(Math.random() * 2 - 1);
          disk.temperatureC = clamp(disk.temperatureC + change, 33, 46);
        }
        homelab.dataChanged();
        await wait(15_000);
      }
    },

    ...dataMethods(homelab, wait),

    async changeVm(vmId, action, progress) {
      const vm = homelab.vms.find((one) => one.id === vmId);
      if (!vm) {
        throw new Problem("This VM doesn't exist anymore.", 404);
      }
      if (action !== "start") {
        progress.step("Shutting down");
        await wait(3000);
        if (vm.name === stubbornVm) {
          throw new Problem(
            `${vm.name} didn't shut down within 90 seconds and is still running. Shut it down from inside, or try again.`,
            504,
          );
        }
        vm.state = "stopped";
        reportVms();
      }
      if (action !== "stop") {
        progress.step("Starting");
        vm.state = "starting";
        reportVms();
        await wait(2500);
        vm.state = "running";
        reportVms();
      }
    },
  };
}

function drift(machine: Machine): void {
  if (!machine.online) return;
  if (machine.cpuUse !== undefined) {
    // Now and then something needs the processor for a moment.
    const goal = Math.random() < 0.08 ? 0.8 : 0.12;
    const next =
      machine.cpuUse +
      (goal - machine.cpuUse) * 0.25 +
      (Math.random() - 0.5) * 0.06;
    machine.cpuUse = Number(clamp(next, 0.01, 0.98).toFixed(3));
  }
  if (machine.memory) {
    const { usedBytes, totalBytes } = machine.memory;
    const next = usedBytes + (Math.random() - 0.5) * 0.01 * totalBytes;
    machine.memory = {
      totalBytes,
      usedBytes: Math.round(clamp(next, 0.3 * totalBytes, 0.85 * totalBytes)),
    };
  }
}

function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}
