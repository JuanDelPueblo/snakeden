import type { Types } from "komodo_client";
import type { Alert } from "../../core/types.ts";
import { readableName } from "./labels.ts";

type Names = {
  /** By Komodo's server id. Servers that aren't in the machine list are missing. */
  machines: Map<string, { id: string; name: string }>;
  /** By the id of a Komodo stack or deployment. */
  apps: Map<string, { id: string; name: string }>;
};

/** Translates Komodo's open alerts. Those about servers outside the machine list are left out. */
export function translateAlerts(alerts: Types.Alert[], names: Names): Alert[] {
  return alerts.flatMap((alert) => {
    // Komodo's "OK" alerts are news, such as waiting config changes, which have their own place.
    if (alert.resolved || alert.level === "OK") return [];
    const data = alert.data.data as { server_id?: string | null };
    const serverId =
      alert.target.type === "Server" ? alert.target.id : data.server_id;
    const machine = serverId ? names.machines.get(serverId) : undefined;
    if (serverId && !machine) return [];
    return {
      id: `komodo/${alert._id?.$oid}`,
      source: "komodo",
      machineId: machine?.id,
      appId: names.apps.get(alert.target.id)?.id,
      ...(alert.data.type === "ServerUnreachable" && { offline: true }),
      level: alert.level === "CRITICAL" ? "critical" : "warning",
      since: new Date(alert.ts).toISOString(),
      ...describe(alert, machine?.name ?? "A machine", names),
    };
  });
}

function describe(
  { data: alert, target }: Types.Alert,
  machine: string,
  names: Names,
): Pick<Alert, "title" | "text"> {
  switch (alert.type) {
    case "ServerUnreachable":
      return {
        title: `${machine} is offline`,
      };
    case "ServerDockerUnavailable":
      return {
        title: `Couldn't load the apps on ${machine}`,
        text: "Docker doesn't answer. Restart the machine if this lasts.",
      };
    case "ServerCpu":
      return {
        title: `${machine} is using ${Math.round(alert.data.percentage)}% of its processor`,
      };
    case "ServerMem":
      return {
        title: `${machine} is using ${used(alert.data)} of its memory`,
      };
    case "ServerDisk":
      return {
        title: `The disk in ${machine} is ${used(alert.data)} full`,
      };
    case "ServerVersionMismatch":
      return {
        title: `Komodo needs an update on ${machine}`,
        text: `It's version ${alert.data.server_version} there, and ${alert.data.core_version} elsewhere.`,
      };
    case "StackUnhealthy":
    case "ContainerUnhealthy": {
      const name =
        names.apps.get(target.id)?.name ?? readableName(alert.data.name);
      const services = "services" in alert.data ? alert.data.services : [];
      return { title: `${unhealthy(name, services)} healthy` };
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

/** The same words as `titleOfTrouble` in the browser, so that a title stays the same when the alert comes. */
function unhealthy(app: string, services: string[]): string {
  const [first] = services;
  if (services.length !== 1 || !first) return `${app} isn't`;
  const part = readableName(first);
  return part.toLowerCase() === app.toLowerCase()
    ? `${app} isn't`
    : `${part} in ${app} isn't`;
}

function used({ used_gb, total_gb }: { used_gb: number; total_gb: number }) {
  return `${Math.round((used_gb / total_gb) * 100)}%`;
}
