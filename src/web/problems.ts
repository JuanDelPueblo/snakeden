import { useMemo, useSyncExternalStore } from "react";
import {
  findAppsOutdated,
  findOutdated,
  findProblems,
  type FoundProblem,
  type Outdated,
} from "@/web/find-problems.ts";
import { readDen, subscribe, useDen } from "@/web/live.ts";

// The command line finds them in the same way, and has no React.
export * from "@/web/find-problems.ts";

export function useProblems(): FoundProblem[] {
  const alerts = useDen("alerts");
  const apps = useDen("apps");
  const automations = useDen("automations");
  const configSources = useDen("configSources");
  const connections = useDen("connections");
  const dens = useDen("dens");
  const machines = useDen("machines");
  const operations = useDen("operations");
  const pools = useDen("pools");
  const vms = useDen("vms");
  const notifications = useDen("notifications");
  return useMemo(
    () =>
      findProblems({
        alerts,
        apps,
        automations,
        configSources,
        connections,
        dens,
        machines,
        operations,
        pools,
        vms,
        notifications,
      }),
    [
      alerts,
      apps,
      automations,
      configSources,
      connections,
      dens,
      machines,
      operations,
      pools,
      vms,
      notifications,
    ],
  );
}

export function useAppsOutdated(): Outdated | undefined {
  return findAppsOutdated(useDen("connections"));
}

/** For a row in a long list, which is drawn again only when this answer changes. */
export function useAreAppsOutdated(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => findAppsOutdated(readDen().connections) !== undefined,
  );
}

export function useOutdated(machineId: string): Outdated | undefined {
  const connections = useDen("connections");
  const machines = useDen("machines");
  return findOutdated(machineId, { connections, machines });
}
