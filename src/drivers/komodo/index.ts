import type { Types } from "komodo_client";
import {
  type AppsDriver,
  type DriverUpdate,
  newerChanges,
  Problem,
  type Report,
} from "../../core/drivers.ts";
import { logError } from "../../core/log.ts";
import type { Alert, ConfigChange, ConfigSource } from "../../core/types.ts";
import {
  checkVersion,
  type Client,
  connect,
  connectionProblem,
  isRefusal,
  requestProblem,
} from "./api.ts";
import type { KnownApp } from "./apps.ts";
import { changeApp, finish, installVersion, runAutomation } from "./changes.ts";
import { translateSync } from "./config.ts";
import type { ConfigRepo } from "./files.ts";
import { appInstalls } from "./installs.ts";
import { readableName } from "./labels.ts";
import { followLogs } from "./logs.ts";
import { createReader, type MachineEntry } from "./read.ts";
import { sleep } from "./time.ts";

type Options = {
  url: string;
  key: string;
  secret: string;
  /** The array may change while the driver runs. `machinesChanged` then has to be called. */
  machines: MachineEntry[];
  /** Whether something else on this machine warns about full disks. Komodo's own warning is left out then. */
  watchesDisks?: (machineId: string) => boolean;
  /** Set when new versions are proposed there. Without it, nothing asks for the files of apps. */
  repo?: ConfigRepo;
};

/**
 * What the den reads together. The websocket tells about changes that Komodo makes, but not about a
 * container that stops by itself or a commit in Git, so every part is also read again after a while.
 * Komodo answers these from memory and its database, and looks at the machines every 15 seconds.
 */
const intervals = { apps: 30_000, automations: 300_000, config: 300_000 };
type Part = keyof typeof intervals;
const parts = Object.keys(intervals) as Part[];
/** What Komodo couldn't give is asked for again after this time. */
const retryInterval = 15_000;

/** For this long after Komodo's own start, it may still wait for its machines to connect. */
const settlingTime = 60_000;
/** For this long after Komodo came back, a machine that seems offline may just not be connected yet. */
const returningTime = 20_000;
/** One change in Komodo sends several messages within moments. */
const settleTime = 300;
const longestWait = 60_000;
const noNames = { machines: new Map(), apps: new Map() };

export function komodoDriver(
  options: Options,
  /** While something starts or runs, a look every few seconds shows its end. Only tests change this. */
  startingInterval = 5000,
): AppsDriver {
  const client = connect(options.url, options.key, options.secret);
  const { machines, repo, watchesDisks } = options;
  const onNews = () => {
    readSoon("apps");
    // Its changes carry the names of apps, which may have been missing.
    readSoon("config");
  };
  const reader = createReader(client, machines, onNews, {
    repo,
    watchesDisks,
  });
  /** In the time of `performance.now()`, because the clock of a computer can be set back. */
  const due: Record<Part, number> = { apps: 0, automations: 0, config: 0 };
  let wake = () => {};
  /** Whether the den has shown the apps at least once. */
  let hasShownApps = false;
  let shownConfig: ConfigSource[] = [];
  let appsAlerts: Alert[] = [];
  /** One alert for each part that Komodo couldn't give the last time. */
  const unread = new Map<Part, Alert>();
  const alerts = () => [...appsAlerts, ...unread.values()];

  function readSoon(part: Part) {
    due[part] = Math.min(due[part], performance.now() + settleTime);
    wake();
  }

  /** Reads and reports until something fails. */
  async function stayConnected(report: Report, signal: AbortSignal) {
    const connectedAt = performance.now();
    const isReturning = hasShownApps;
    checkVersion((await client.read("GetVersion", {})).version);
    if (!isTidy) {
      isTidy = true;
      // Nobody waits for it, and the next start of the den tries again.
      installer?.tidy().catch(() => {});
    }
    for (const part of parts) due[part] = 0;
    const socket = openSocket(client, {
      // A change can be missed between two sockets.
      onOpen: () => parts.forEach(readSoon),
      onChange: (target) => affectedParts(target).forEach(readSoon),
      onClose: () => readSoon("apps"),
    });
    try {
      while (!signal.aborted) {
        const now = parts.filter((part) => due[part] <= performance.now());
        if (now.length > 0) {
          for (const part of now)
            due[part] = performance.now() + intervals[part];
          // Alerts and config use the names of apps, so apps go first.
          const connection = { state: "connected" } as const;
          const age = performance.now() - connectedAt;
          const apps = now.includes("apps") ? await reader.apps() : {};
          const isMissing = apps.machines?.some(({ online }) => !online);
          // What was known before is closer to the truth than "offline" in these seconds.
          const canShow = !(isMissing && isReturning && age < returningTime);
          if (signal.aborted) return;
          // Reported on their own, because they matter most and the others can be slow.
          if (now.includes("apps") && canShow) {
            appsAlerts = apps.alerts ?? [];
            report({ connection, ...apps, alerts: alerts() });
            hasShownApps = true;
          }
          const update: DriverUpdate = {};
          await Promise.all([
            now.includes("automations") &&
              readPart("automations", async () => {
                update.automations = await reader.automations();
              }),
            now.includes("config") &&
              readPart("config", async () => {
                update.configSources = await reader.configSources();
              }),
          ]);
          if (signal.aborted) return;
          report({ connection, ...update, alerts: alerts() });
          shownConfig = update.configSources ?? shownConfig;
          if (
            apps.apps?.some(({ state }) => state === "starting") ||
            (isMissing && age < settlingTime) ||
            reader.awaitsMachine()
          ) {
            due.apps = Math.min(due.apps, performance.now() + startingInterval);
          }
          // Its end can be missed, and "Running" would then stay on screen for minutes.
          if (update.automations?.some(({ running }) => running)) {
            due.automations = Math.min(
              due.automations,
              performance.now() + startingInterval,
            );
          }
          socket.reopenIfClosed();
        }
        const pause = new AbortController();
        wake = () => pause.abort();
        const next = Math.min(...parts.map((part) => due[part]));
        await sleep(
          Math.max(0, next - performance.now()),
          AbortSignal.any([signal, pause.signal]),
        );
      }
    } finally {
      socket.close();
    }
  }

  const installer =
    repo &&
    appInstalls(client, repo, machines, reader.knownApps, () => {
      readSoon("apps");
      readSoon("config");
    });
  /** What an earlier den has left is looked for once, by the first connection that works. */
  let isTidy = !installer;

  /** Reads something that the apps can do without. It fails only when Komodo itself doesn't answer. */
  async function readPart(
    part: keyof typeof partNames,
    read: () => Promise<void>,
  ) {
    try {
      await read();
      unread.delete(part);
    } catch (error) {
      await client.read("GetVersion", {});
      if (!unread.has(part)) logMistake(error);
      due[part] = Math.min(due[part], performance.now() + retryInterval);
      unread.set(part, {
        id: `komodo/unread/${part}`,
        source: "komodo",
        level: "warning",
        title: `Couldn't load the ${partNames[part]}`,
        text: `What is shown may be old. ${connectionProblem(error)}`,
        since: unread.get(part)?.since ?? new Date().toISOString(),
      });
    }
  }

  function findApp(id: string): KnownApp {
    const app = reader.knownApps().find((app) => app.id === id);
    if (!app) throw new Problem("This app doesn't exist anymore.", 404);
    return app;
  }

  /** Komodo answers from its last look at Git when that is less than five seconds old. */
  async function refreshSync(sync: string) {
    try {
      return await client.write("RefreshResourceSyncPending", { sync });
    } catch (error) {
      throw requestProblem(
        error,
        `Couldn't check ${readableName(sync)} for changes.`,
      );
    }
  }

  return {
    id: "komodo",
    name: "Apps",
    installs: installer,

    async run(report, signal) {
      let wait = 1000;
      while (!signal.aborted) {
        const connectedReport: Report = (update) => {
          wait = 1000;
          report(update);
        };
        try {
          await stayConnected(connectedReport, signal);
        } catch (error) {
          if (signal.aborted) return;
          const problem = connectionProblem(error);
          logMistake(error);
          report({ connection: { state: "failed", problem } });
          if (isRefusal(error)) wait = longestWait;
          const pause = new AbortController();
          // A change that has just worked shows that Komodo is back, for example after its restart.
          if (!isRefusal(error)) wake = () => pause.abort();
          await sleep(wait, AbortSignal.any([signal, pause.signal]));
          wait = Math.min(wait * 2, longestWait);
        }
      }
    },

    machinesChanged: () => parts.forEach(readSoon),

    async changeApp(appId, action, progress, version) {
      const app = findApp(appId);
      try {
        await (version && repo
          ? installVersion(client, repo, app, version, progress)
          : changeApp(client, app, action, progress));
      } finally {
        readSoon("apps");
      }
    },

    async checkFiles(appId) {
      const app = reader.knownApps().find(({ id }) => id === appId);
      if (!app) return;
      try {
        await client.write("RefreshStackCache", { stack: app.komodoName });
        readSoon("apps");
      } catch {
        // The last answer stays, and an update asks again before it changes anything.
      }
    },

    appLogs: (appId, lines, signal) =>
      followLogs(client, () => findApp(appId), lines, signal),

    async runAutomation(id, progress) {
      try {
        reader.needAutomation(id);
        await runAutomation(client, id, progress);
      } finally {
        readSoon("automations");
      }
    },

    async checkConfig(sync) {
      try {
        await refreshSync(sync);
        reader.configChecked(sync);
      } finally {
        readSoon("config");
      }
    },

    async applyConfig(sync, commit, progress) {
      const source = shownConfig.find(({ id }) => id === sync);
      const seen = new Set(source?.changes.map(changeKey));
      try {
        progress.step("Looking for newer changes");
        const refreshed = await refreshSync(sync);
        const { pending_hash } = refreshed.info ?? {};
        if (pending_hash && pending_hash !== commit) throw newerChanges();
        // Without Git there is no commit to compare, and Komodo asks Git once more when it applies.
        const { problem, changes } = translateSync(refreshed, noNames);
        if (problem) throw new Problem(problem);
        // Komodo's side can change without a commit, for example when someone makes an app there.
        if (!changes.every((change) => seen.has(changeKey(change)))) {
          throw new Problem(
            "There are other changes by now. Look at them and apply again.",
            409,
          );
        }
        progress.step("Applying the changes");
        await finish(client, () => client.execute("RunSync", { sync }));
        reader.configChecked(sync);
      } finally {
        parts.forEach(readSoon);
      }
    },
  };
}

const partNames = { automations: "automations", config: "config changes" };

/** Komodo's client never throws an error of its own, so such a one is a mistake in here. */
function logMistake(error: unknown) {
  if (error instanceof Error && !(error instanceof Problem)) {
    logError("An answer from Komodo couldn't be understood", error);
  }
}

const changeKey = ({ kind, id }: ConfigChange) => `${kind} ${id}`;

/**
 * Komodo sends a message for each step of each change. A closed socket isn't a problem by itself: the
 * regular reads go on, and tell whether Komodo still answers.
 */
function openSocket(
  client: Client,
  on: {
    onOpen: () => void;
    onChange: (target: Types.ResourceTarget["type"]) => void;
    onClose: () => void;
  },
) {
  let stopped = false;
  let openedAt = 0;
  let socket = open();
  function open() {
    openedAt = performance.now();
    return client.get_update_websocket({
      on_login: on.onOpen,
      on_update: ({ target }) => on.onChange(target.type),
      on_close: () => {
        if (!stopped) on.onClose();
      },
    });
  }
  return {
    reopenIfClosed() {
      const closed = socket.readyState === WebSocket.CLOSED;
      if (closed && performance.now() - openedAt > intervals.apps)
        socket = open();
    },
    close() {
      stopped = true;
      socket.close();
    },
  };
}

function affectedParts(target: Types.ResourceTarget["type"]): Part[] {
  switch (target) {
    case "Procedure":
    case "Action":
      return ["automations"];
    case "ResourceSync":
      // Applying the config can change everything.
      return parts;
    case "Repo":
      return ["config"];
    default:
      return ["apps"];
  }
}
