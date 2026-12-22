import type { Types } from "komodo_client";
import { upperFirst } from "../../core/change-words.ts";
import type { Alert, App, Machine } from "../../core/types.ts";
import { readableName } from "./labels.ts";

type Names = {
  /** By Komodo's server id. Servers that aren't in the machine list are missing. */
  machines: Map<string, { id: string; name: string }>;
  /** By the id of a Komodo stack or deployment. */
  apps: Map<string, Pick<App, "id" | "name" | "services" | "links">>;
  /** The ids of servers that aren't offline, whatever an alert from a moment ago says. */
  notOffline?: Set<string>;
  watchesDisks?: (machineId: string) => boolean;
  updatesKomodo?: (machineId: string) => boolean;
  /** The disk that a server shows at a path, as far as the den knows. */
  diskAt?: (serverId: string, path: string) => Disk | undefined;
};
type Disk = NonNullable<Machine["disks"]>[number];

/** Docker shows a container its own disk at these places. */
export const dockerMounts = ["/etc/hostname", "/etc/hosts", "/etc/resolv.conf"];

/** Also for Komodo 2.3, which has no such alert. */
export const dockerSilent = (machine: string) => ({
  title: `Couldn't load the apps on ${machine}`,
  text: "Docker doesn't answer. Restart the machine if this lasts.",
});

/** Translates Komodo's open alerts. Those about servers outside the machine list are left out. */
export function translateAlerts(all: Types.Alert[], names: Names): Alert[] {
  // Komodo's "OK" alerts are news, such as waiting config changes, which have their own place.
  const alerts = all.filter(
    ({ resolved, level }) => !resolved && level !== "OK",
  );
  const disks = groupByDisk(alerts, names);
  return alerts.flatMap((alert) => {
    // The oldest alert about a disk stands for the others.
    const disk = disks.find(({ same }) => same.includes(alert));
    if (disk && disk.same[0] !== alert) return [];
    const data = alert.data.data as { server_id?: string | null };
    const serverId =
      alert.target.type === "Server" ? alert.target.id : data.server_id;
    const machine = serverId ? names.machines.get(serverId) : undefined;
    if (serverId && !machine) return [];
    const isUnreachable = alert.data.type === "ServerUnreachable";
    if (isUnreachable && names.notOffline?.has(serverId!)) return [];
    if (disk && names.watchesDisks?.(machine!.id)) return [];
    const isOld = alert.data.type === "ServerVersionMismatch";
    if (isOld && names.updatesKomodo?.(machine!.id)) return [];
    // Komodo gives trouble that comes back a new id each time. A machine can have several full disks, and
    // the order of the places that show one can change.
    const [path = ""] = (disk?.same ?? [alert])
      .map(({ data }) => (data.data as { path?: string }).path ?? "")
      .sort();
    return {
      id: `komodo/${alert.data.type}/${alert.target.id}${path}`,
      source: "komodo",
      machineId: machine?.id,
      appId: names.apps.get(alert.target.id)?.id,
      ...(isUnreachable && { offline: true }),
      level:
        !isUnreachable &&
        (disk?.same ?? [alert]).some(({ level }) => level === "CRITICAL")
          ? "critical"
          : "warning",
      since: new Date(alert.ts).toISOString(),
      ...(disk
        ? { title: diskTitle(disk, machine?.name ?? "a machine") }
        : describe(alert, machine?.name ?? "A machine", names)),
    };
  });
}

type DiskAlerts = { name: string; use: number; same: Types.Alert[] };

/** Komodo has an alert for each place that shows a disk, and a container sees one disk in several. */
function groupByDisk(alerts: Types.Alert[], { diskAt }: Names): DiskAlerts[] {
  const found = new Map<Disk | string, DiskAlerts>();
  const oldestFirst = alerts.toSorted(
    (a, b) =>
      a.ts - b.ts || (a._id?.$oid ?? "").localeCompare(b._id?.$oid ?? ""),
  );
  for (const alert of oldestFirst) {
    if (alert.data.type !== "ServerDisk") continue;
    const { path = "/", used_gb, total_gb } = alert.data.data;
    const disk = diskAt?.(alert.target.id, path);
    const place = dockerMounts.includes(path) ? "/" : path;
    const name = disk?.name ?? place.split("/").findLast(Boolean) ?? "Disk";
    const key = disk ?? `${alert.target.id} ${place}`;
    const group = found.get(key) ?? { name, use: 0, same: [] };
    found.set(key, group);
    group.same.push(alert);
    // Komodo changes the numbers of an open alert only when it gets worse, so they can be old.
    const { usedBytes = 0, totalBytes = 1 } = disk?.usage ?? {};
    group.use = Math.max(group.use, used_gb / total_gb, usedBytes / totalBytes);
  }
  return [...found.values()];
}

function diskTitle({ name, use }: DiskAlerts, machine: string): string {
  const disk =
    name === "Disk"
      ? "The disk"
      : name === "System disk"
        ? "The system disk"
        : `The disk "${name}"`;
  return `${disk} in ${machine} is ${percent(use)} full`;
}

function describe(
  { data: alert, target }: Types.Alert,
  machine: string,
  names: Names,
): Pick<Alert, "title" | "text"> {
  switch (alert.type) {
    case "ServerUnreachable":
      return {
        title: `Couldn't load the apps on ${machine}`,
        text: "Komodo can't reach it. Restart the machine if this lasts.",
      };
    case "ServerDockerUnavailable":
      return dockerSilent(machine);
    case "ServerCpu":
      return {
        title: `${machine} is using ${Math.round(alert.data.percentage)}% of its processor`,
      };
    case "ServerMem":
      return {
        title: `${machine} is using ${percent(alert.data.used_gb / alert.data.total_gb)} of its memory`,
      };
    case "ServerVersionMismatch":
      return {
        title: `Komodo needs an update on ${machine}`,
        text: `It's version ${alert.data.server_version} there, and ${alert.data.core_version} elsewhere.`,
      };
    case "StackUnhealthy":
    case "ContainerUnhealthy": {
      const app = names.apps.get(target.id);
      const name = app?.name ?? readableName(alert.data.name);
      const [part, ...others] =
        "services" in alert.data ? alert.data.services : [];
      // The same words as `titleOfTrouble` in the browser, so that the title stays when the alert comes.
      if (!app || app.services.length < 2 || !part || others.length > 0) {
        return { title: `${name} isn't healthy` };
      }
      const label =
        app.links.find(({ tile }) => tile?.service === part)?.label ?? part;
      return {
        title:
          label.toLowerCase() === name.toLowerCase()
            ? `${name} isn't healthy`
            : `${upperFirst(label)} in ${name} isn't healthy`,
      };
    }
    case "SwarmUnhealthy":
      return {
        title: `Some apps on ${readableName(alert.data.name)} aren't running properly`,
      };
    default: {
      const name = "name" in alert.data ? alert.data.name : undefined;
      return {
        title: name
          ? `Komodo reports a problem with ${readableName(name)}`
          : "Komodo reports a problem",
      };
    }
  }
}

const percent = (share: number) => `${Math.round(share * 100)}%`;
