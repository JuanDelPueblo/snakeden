import { Problem } from "../../core/drivers.ts";
import type { Homelab } from "./homelab.ts";
import { garage, setAppState } from "./homelab.ts";
import type { Wait } from "./index.ts";

/** What goes wrong in the pretend homelab when somebody wants to see it. */
export type Trouble = {
  /** The machine that `takeOffline` is about. */
  machine: { id: string; name: string };
  takeOffline(): void;
  bringBack(): void;
  /** The next new version of an app that runs doesn't work, and the one before comes back. */
  failNextUpdate(): void;
};

/** Refuses what a machine that is off can't do. */
export function requireOnline({ machines }: Homelab, machineId: string): void {
  const machine = machines.find(({ id }) => id === machineId);
  if (machine?.online !== false) return;
  throw new Problem(
    `${machine.name} doesn't answer. Make sure that it's on, and try again.`,
    503,
  );
}

/** For a change on a machine, which ends when that goes off in the middle of it. */
export function waitOn(homelab: Homelab, machineId: string, wait: Wait): Wait {
  return async (ms) => {
    await wait(ms);
    requireOnline(homelab, machineId);
  };
}

export function sampleTrouble(
  homelab: Homelab,
  publish: () => void,
  wait: Wait,
): Trouble {
  /** The apps that ran when the machine went off. */
  let ran = new Set<string>();
  const find = () => homelab.machines.find(({ id }) => id === garage);
  const ownApps = () =>
    homelab.apps.filter(({ machineId }) => machineId === garage);

  return {
    machine: { id: garage, name: find()?.name ?? "" },

    takeOffline() {
      const machine = find();
      if (!machine?.online) return;
      machine.online = false;
      machine.offlineSince = new Date().toISOString();
      ran = new Set();
      for (const app of ownApps()) {
        if (app.state !== "stopped") ran.add(app.id);
        setAppState(app, "unknown");
      }
      publish();
    },

    bringBack() {
      const machine = find();
      // Without this, it is restarting and comes back by itself.
      if (!machine?.offlineSince) return;
      machine.online = true;
      machine.startedAt = new Date().toISOString();
      delete machine.offlineSince;
      for (const app of ownApps()) {
        setAppState(app, ran.has(app.id) ? "starting" : "stopped");
      }
      publish();
      void wait(2500).then(() => {
        if (!machine.online) return;
        for (const app of ownApps()) {
          if (app.state === "starting") setAppState(app, "running");
        }
        publish();
      });
    },

    failNextUpdate() {
      homelab.nextUpdateFails = true;
    },
  };
}
