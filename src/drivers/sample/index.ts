import { SampleHour, sampleLoads } from "./loads.ts";
import {
  type AppsDriver,
  type DescribeImage,
  type Driver,
  type MachinesDriver,
  moreChanges,
  newerChanges,
  type NewVersion,
  Problem,
  type Progress,
  type Report,
  type TopicEvent,
  type TopicsDriver,
  type VmsDriver,
} from "../../core/drivers.ts";
import { contentId } from "../../core/content-id.ts";
import type { Den } from "../../core/den.ts";
import type { Api } from "../../core/http.ts";
import type { MachineCare } from "../../core/machine-care.ts";
import { MachineList } from "../../core/machine-list.ts";
import type { SampleKind } from "../../core/settings.ts";
import type { App, AppAction, LogLine } from "../../core/types.ts";
import {
  automationsIn,
  describeIn,
  failedRun,
  failsIn,
  sampleLog,
} from "./automations.ts";
import { backupsDriver, syncSampleBackups } from "./backups.ts";
import { seal, secretsOf } from "./files.ts";
import {
  buildHomelab,
  canLockOut,
  forgetTrouble,
  home,
  type Homelab,
  setAppState,
  stubbornVm,
  withActions,
  withVmActions,
} from "./homelab.ts";
import { sampleHomeDen } from "./home-den.ts";
import { describeSampleImage, sampleInstalls } from "./installs.ts";
import { logLine, newestLine, untilLine } from "./logs.ts";
import { sampleMachine } from "./machine-settings.ts";
import { sampleCare } from "./machines.ts";
import { messagesDriver, sampleTopics } from "./messages.ts";
import {
  requireOnline,
  sampleTrouble,
  type Trouble,
  waitOn,
} from "./trouble.ts";
import { updatesDriver } from "./updates.ts";

/**
 * A pretend homelab for development and tests. `pace` stretches or shortens every wait, so that
 * tests don't have to sit through them.
 */
export function sampleHomelab(
  kind: SampleKind,
  pace = 1,
  receive: (event: TopicEvent) => void = () => {},
): {
  machines: MachineList;
  drivers: Driver[];
  care: MachineCare;
  messages?: { driver: TopicsDriver; topics: string[] };
  homeDen?: (den: Den, url: URL) => Api;
  describeImage: DescribeImage;
  /** Nothing uses it by itself. */
  trouble: Trouble;
} {
  const homelab = buildHomelab(kind);
  const wait = (ms: number) => Bun.sleep(ms * pace);
  const machines = new MachineList(
    homelab.machines.map(({ id, name, canSetUpAgain }) => ({
      id,
      name,
      canSetUpAgain,
    })),
  );
  const apps = appsDriver(homelab, wait);
  const backups = backupsDriver(homelab, wait, () => apps.publish());
  const messages =
    kind === "empty"
      ? undefined
      : { driver: messagesDriver(kind, receive, wait), topics: sampleTopics };
  return {
    machines,
    care: sampleCare(homelab, machines, apps.publish, wait),
    drivers: [
      apps,
      storageDriver(homelab, wait, (text) => {
        syncSampleBackups(homelab, home, text);
        backups.publish();
      }),
      backups,
      ...(kind === "empty" ? [] : [updatesDriver(homelab, wait)]),
      ...(messages ? [messages.driver] : []),
    ],
    messages,
    ...(kind === "homelab" && {
      homeDen: (den: Den, url: URL) =>
        sampleHomeDen({ den, url, wait, homelab, publish: apps.publish }),
    }),
    describeImage: describeSampleImage,
    trouble: sampleTrouble(homelab, apps.publish, wait),
  };
}

/** How long risky changes of the machine work before they're undone. */
const trialMs = 5 * 60 * 1000;

export type Wait = (ms: number) => Promise<void>;

function appsDriver(
  homelab: Homelab,
  wait: Wait,
): AppsDriver & { publish: () => void } {
  const hour = new SampleHour(homelab);
  let report: Report = () => {};
  const reportApps = () =>
    report({
      apps: homelab.apps.map((app) => withActions(app, homelab.proposals)),
      appFiles: homelab.apps.map(({ id }) => ({
        appId: id,
        files: [...(homelab.files.get(id)?.keys() ?? [])],
        undeployed: homelab.undeployed.get(id),
        runs: runsOf(id),
      })),
    });
  const runsOf = (id: string) => `start-${homelab.starts.get(id) ?? 0}`;
  /** The apps whose next start with new settings works, because the last one didn't. */
  const willWork = new Set<string>();
  /** Ends the runs that go on, by automation. */
  const stops = new Map<string, () => void>();
  const reportAutomations = () =>
    report({ automations: homelab.automations.map((one) => ({ ...one })) });
  /** After the files of an app have changed. */
  function readAutomations(app: App) {
    const { automations, files } = homelab;
    const since = new Date().toISOString();
    const own = automationsIn(app, files.get(app.id), automations).map((one) =>
      automations.some(({ id }) => id === one.id) ? one : { ...one, since },
    );
    const isOwn = ({ appId }: { appId?: string }) => appId === app.id;
    homelab.automations = [...automations.filter((one) => !isOwn(one)), ...own];
    reportAutomations();
  }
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

  function findReachable(id: string) {
    const app = findApp(id);
    requireOnline(homelab, app.machineId);
    return app;
  }
  const waitWith = ({ machineId }: App) => waitOn(homelab, machineId, wait);

  /** The way back from a new version that doesn't work. */
  async function goBack(
    app: App,
    version: NewVersion | undefined,
    progress: Progress,
  ): Promise<never> {
    const wait = waitWith(app);
    const before = app.services.map(({ image }) => image);
    progress.step("Stopping the app");
    await wait(1500);
    for (const service of app.services) {
      service.image = version?.images[service.name] ?? service.image;
    }
    progress.step("Starting the app");
    setAppState(app, "starting");
    reportApps();
    await wait(1500);
    const failedAt = "Waiting until it's healthy";
    progress.step(failedAt);
    setAppState(app, "unhealthy");
    reportApps();
    await wait(3000);
    const recovery = "Going back to the version before";
    progress.step(recovery, { recovery: { failedAt, status: "running" } });
    setAppState(app, "stopped");
    reportApps();
    await wait(1500);
    for (const [index, service] of app.services.entries()) {
      service.image = before[index]!;
    }
    setAppState(app, "running");
    // Git keeps a version that nobody has proposed there, but it isn't offered again.
    app.updateAvailable = false;
    progress.step(recovery, { recovery: { failedAt, status: "succeeded" } });
    await version?.takeBack?.();
    reportApps();
    throw new Problem(
      `The new version of ${app.name} exited repeatedly. The previous version is running again with its earlier data.${version?.takeBack ? " Git has the version before again too." : ""}`,
    );
  }

  function commandOf(automationId: string): string {
    const [machine, name, id = ""] = automationId.split("/");
    const files = homelab.files.get(`${machine}/${name}`);
    if (!files) return "";
    const { work } = describeIn(files, id) ?? {};
    return work?.command ?? "";
  }

  return {
    id: "sample-apps",
    name: "Apps",

    publish() {
      reportMachines();
      reportApps();
      report({ alerts: homelab.alerts });
    },

    async run(send, signal) {
      report = send;
      await wait(400);
      report({
        connection: { state: "connected" },
        // The other driver knows what the storage and the virtual machines add.
        machines: homelab.machines.map((machine) => ({
          ...machine,
          capabilities: ["apps"],
        })),
        alerts: homelab.alerts,
        bookmarks: homelab.bookmarks,
        loads: sampleLoads(homelab),
        pastLoads: hour.read(),
      });
      reportApps();
      reportAutomations();
      reportConfig();

      while (!signal.aborted) {
        await wait(2000);
        const loads = sampleLoads(homelab);
        hour.add(loads);
        report({ loads, pastLoads: hour.read() });
      }
    },

    async checkFiles() {
      reportApps();
    },

    async changeApp(appId, action, progress, version) {
      const app = findReachable(appId);
      const wait = waitWith(app);
      const stop = async () => {
        progress.step("Stopping the app");
        await wait(1500);
        setAppState(app, "stopped");
        reportApps();
      };
      const start = async () => {
        progress.step("Starting the app");
        setAppState(app, "starting");
        reportApps();
        await wait(1500);
        progress.step("Waiting until it's healthy");
        await wait(1500);
        if (app.name === "Paperless-ngx" && action !== "start") {
          setAppState(app, "unhealthy");
          reportApps();
          throw new Problem(
            "Paperless-ngx started, but it can't reach its database. Look at its logs, then stop it and start it again.",
          );
        }
        setAppState(app, "running");
        if (app.startInstalls) {
          delete app.startInstalls;
          app.installed = `installed-${Date.now()}`;
          app.canRemove = true;
        }
        forgetTrouble(homelab, app);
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
          const wasStopped = app.state === "stopped";
          if (version?.settings && app.state === "unknown") {
            throw new Problem(`${app.name} can't be updated right now.`, 409);
          }
          const undeployed = homelab.undeployed.get(app.id);
          if (version && undeployed && undeployed.id !== version.undeployed) {
            throw moreChanges(app.name);
          }
          if (version) {
            await version.accept(runsOf(app.id));
            progress.step(
              version.settings
                ? "Waiting until the new settings arrive"
                : "Waiting until the new version arrives",
            );
            await wait(1500);
          }
          if (version?.leavesStopped) {
            progress.step("Changing the automations");
            await wait(800);
            readAutomations(app);
            // The app itself is another one only without its build.
            const changed = Object.keys(version.images).some((name) =>
              app.services.some((one) => one.name === name),
            );
            if (!changed) {
              version.arrived();
              return;
            }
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
          if (
            homelab.nextUpdateFails &&
            !version?.settings &&
            app.state === "running"
          ) {
            homelab.nextUpdateFails = false;
            await goBack(app, version, progress);
          }
          app.updateAvailable = false;
          const at = new Date().toISOString();
          app.earlier = [
            {
              ...{ id: `earlier-${at}`, at, before: "update" as const },
              images: app.services.map(({ name, image }) => ({
                ...{ service: name, image },
              })),
            },
            ...(app.earlier ?? []),
          ].slice(0, 5);
          homelab.undeployed.delete(app.id);
          homelab.starts.set(app.id, (homelab.starts.get(app.id) ?? 0) + 1);
          for (const service of app.services) {
            service.image = version?.images[service.name] ?? service.image;
          }
          if (wasStopped && !version?.settings) reportApps();
          else {
            await stop();
            await start();
          }
          version?.arrived();
          readAutomations(app);
          reportApps();
        },
      };
      await run[action]();
    },

    ...sampleInstalls(homelab, wait, () => reportApps()),

    async undoApp(appId, earlier, installed, progress) {
      const app = findReachable(appId);
      const wait = waitWith(app);
      const state = app.earlier?.find(({ id }) => id === earlier);
      if (!state || app.installed !== installed) {
        throw new Problem("Another version of this app runs by now.", 409);
      }
      const now = app.services.map(({ name, image }) => ({
        ...{ service: name, image },
      }));
      progress.step("Stopping the app");
      await wait(1000);
      setAppState(app, "stopped");
      reportApps();
      progress.step("Installing the version from that time");
      await wait(1500);
      for (const service of app.services) {
        const before = state.images.find((one) => one.service === service.name);
        if (before) service.image = before.image;
      }
      const at = new Date().toISOString();
      app.installed = `installed-${at}`;
      app.earlier = [
        { id: `earlier-${at}`, at, before: "undo" as const, images: now },
        ...(app.earlier ?? []),
      ].slice(0, 5);
      progress.step("Starting the app");
      setAppState(app, "starting");
      reportApps();
      await wait(1500);
      setAppState(app, "running");
      reportApps();
    },

    async removeApp(appId, { keepData }, progress) {
      const app = findReachable(appId);
      const wait = waitWith(app);
      progress.step("Stopping the app");
      await wait(1000);
      setAppState(app, "stopped");
      reportApps();
      progress.step("Removing it");
      await wait(1500);
      // Git still has it, so it can come back.
      for (const key of ["installed", "earlier", "canRemove"] as const) {
        delete app[key];
      }
      if (!keepData) delete app.dataBytes;
      app.startInstalls = true;
      app.updateAvailable = false;
      reportApps();
      if (keepData) {
        const name = appId.split("/")[1];
        progress.step(
          `Its data is in /var/lib/snakeden/removed/${name}-20261222 now.`,
        );
      }
    },

    async sealSecrets(appId, values) {
      await wait(600);
      const file = secretsOf(appId);
      const before = homelab.files.get(appId)?.get(file);
      const own = values.map(({ name, value }) => [name, value]);
      return {
        file,
        seen: before === undefined ? "" : contentId(before),
        text: seal(Object.fromEntries(own), before),
      };
    },

    async *appLogs(appId, lines, signal, service) {
      const app = findApp(appId);
      const isWanted = (one: LogLine) => !service || one.service === service;
      const machine = homelab.machines.find(({ id }) => id === app.machineId);
      if (machine?.online === false) {
        throw new Problem(
          `${machine.name} is offline, so its logs can't be loaded. Turn it on and try again.`,
        );
      }
      let index = newestLine();
      // One part writes only some of them.
      const looked = service ? lines * 20 : lines;
      yield Array.from({ length: looked }, (_, place) =>
        logLine(app, index - looked + 1 + place),
      )
        .filter(isWanted)
        .slice(-lines);
      while (!signal.aborted && app.state !== "stopped") {
        index += 1;
        await Bun.sleep(Math.max(untilLine(index), 0));
        if (!signal.aborted) yield [logLine(app, index)].filter(isWanted);
      }
    },

    async runAutomation(automationId, progress) {
      // The list is another one after the files of an app have changed, also in the middle of a run.
      const find = () =>
        homelab.automations.find((one) => one.id === automationId);
      const automation = find();
      if (!automation) {
        throw new Problem("This automation doesn't exist anymore.", 404);
      }
      automation.running = true;
      reportAutomations();
      const startedAt = new Date().toISOString();
      const stopping = Promise.withResolvers<true>();
      stops.set(automationId, () => stopping.resolve(true));
      const command = commandOf(automationId);
      const problem = failsIn(command) ? failedRun : undefined;
      const fails = problem !== undefined;
      progress.step("Getting ready");
      await wait(1000);
      progress.step(automation.shortName ?? automation.name);
      const isStopped = await Promise.race([wait(4000), stopping.promise]);
      stops.delete(automationId);
      Object.assign(find() ?? {}, {
        running: false,
        lastRun: {
          ...{ at: new Date().toISOString(), startedAt },
          succeeded: !fails && !isStopped,
          ...(isStopped && { stopped: true }),
          ...{ problem },
        },
      });
      reportAutomations();
      if (fails) throw new Problem(problem);
      if (isStopped) {
        throw new Problem("Somebody stopped it before it was done.");
      }
    },

    async stopAutomation(automationId) {
      stops.get(automationId)?.();
      await wait(300);
    },

    async automationLog(automationId) {
      const automation = homelab.automations.find(
        ({ id }) => id === automationId,
      );
      await wait(200);
      const lines = sampleLog(automationId, commandOf(automationId));
      const at = automation?.lastRun?.at;
      return (automation?.running ? lines.slice(0, 2) : lines).map((text) => ({
        ...{ service: "", stream: "stdout" as const, text },
        ...(at && { at }),
      }));
    },

    findVersions: () => wait(1200),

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
      const risky = canLockOut(sourceId)
        ? source.changes.filter(({ warning }) => warning)
        : [];
      for (const change of [...source.changes]) {
        const { kind, title } = change;
        const verb = { add: "Adding", change: "Changing", remove: "Removing" };
        progress.step(kind === "machine" ? title : `${verb[kind]} ${title}`);
        await wait(1500);
        source.changes = source.changes.filter((one) => one !== change);
        reportConfig();
      }
      if (risky.length === 0) return;
      const trial = {
        titles: risky.map(({ title }) => title),
        until: new Date(Date.now() + trialMs).toISOString(),
      };
      source.trial = trial;
      reportConfig();
      void wait(trialMs).then(() => {
        if (source.trial !== trial) return;
        delete source.trial;
        source.changes = [...risky, ...source.changes];
        reportConfig();
      });
    },

    async keepConfig(sourceId) {
      await wait(400);
      const source = homelab.configSources.find((one) => one.id === sourceId);
      if (source) delete source.trial;
      reportConfig();
    },
  };
}

function storageDriver(
  homelab: Homelab,
  wait: Wait,
  refreshBackups: (text: string) => void,
): VmsDriver & MachinesDriver {
  let report: Report = () => {};
  const reportVms = () => report({ vms: homelab.vms.map(withVmActions) });

  const showAll = () => {
    reportVms();
    report({ shares: homelab.shares });
  };
  return {
    ...sampleMachine(homelab, wait, showAll, refreshBackups),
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
      reportVms();
      while (!signal.aborted) {
        for (const disk of homelab.pools.flatMap((pool) => pool.disks)) {
          if (disk.temperatureC === undefined) continue;
          const change = Math.round(Math.random() * 2 - 1);
          disk.temperatureC = clamp(disk.temperatureC + change, 33, 46);
        }
        const { pools, shares, snapshots } = homelab;
        report({ pools, shares, snapshots });
        await wait(15_000);
      }
    },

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

function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}
