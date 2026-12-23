import type { Den } from "../../core/den.ts";
import { Problem } from "../../core/drivers.ts";
import { logError } from "../../core/log.ts";
import type { App } from "../../core/types.ts";
import { startUpdate } from "./update-app.ts";

const defaultTiming = {
  lookMs: 30_000,
  /** How long to wait after a try that said nothing about the version, for example without a connection. */
  againMs: 60 * 60_000,
  /** The same for one that has changed nothing, because the machine was busy or didn't answer. */
  soonMs: 5 * 60_000,
};
const mostTries = 3;

/**
 * Installs new versions of apps that update by themselves, one app at a time on each machine. A person has
 * to look at a major version, at one whose name says too little, at one that went wrong before, and at anything else that Git has for the app.
 */
export function updateByItself(
  den: Den,
  signal: AbortSignal,
  timing: Partial<typeof defaultTiming> = {},
): void {
  const { lookMs, againMs, soonMs } = { ...defaultTiming, ...timing };
  /** By app and commit. After a restart of the den, everything gets its tries again. */
  const tries = new Map<string, { count: number; notBefore: number }>();

  function look(): void {
    const { apps, machines, operations } = den.state.read();
    const busy = new Set(
      operations
        .filter(({ status }) => status === "running")
        .map(({ target }) => target.id.replace(/^agent:/, "").split("/")[0]),
    );
    for (const app of apps) {
      const { machineId } = app;
      const isThere = machines.some(
        ({ id, online }) => id === machineId && online,
      );
      if (!isThere || busy.has(machineId)) continue;
      const update = nextOf(app);
      if (!update) continue;
      const key = `${app.id} ${update.commit}`;
      const { count, notBefore } = tries.get(key) ?? { count: 0, notBefore: 0 };
      if (count >= mostTries || performance.now() < notBefore) continue;
      const version = den.state.findUpdate(app, update.id);
      if (!version) continue;
      tries.set(key, { count, notBefore: performance.now() + soonMs });
      startUpdate(den, app, version, true, () =>
        tries.set(key, {
          count: count + 1,
          notBefore: performance.now() + againMs,
        }),
      );
      busy.add(machineId);
    }
  }

  const timer = setInterval(() => {
    try {
      look();
    } catch (error) {
      if (!(error instanceof Problem)) {
        logError("Couldn't look for updates to install", error);
      }
    }
  }, lookMs);
  signal.addEventListener("abort", () => clearInterval(timer), { once: true });
}

function nextOf(app: App) {
  const { updatesItself, isBusy, state, actions } = app;
  const { updates = [], otherChanges } = app;
  // An automation can take hours, and an update would end it.
  if (isBusy) return undefined;
  // Nobody could tell afterwards whether the new version has broken it.
  if (!updatesItself || state !== "running" || otherChanges) return undefined;
  if (!actions.includes("update")) return undefined;
  return updates.find(
    ({ problem, major, unsure, failedBefore, settings }) =>
      !problem && !major && !unsure && !failedBefore && !settings,
  );
}
