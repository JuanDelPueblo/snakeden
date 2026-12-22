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
        text: "Check its power and network.",
      };
    case "ServerDockerUnavailable":
      return {
        title: `The apps on ${machine} can't be seen`,
        text: "The system that runs them doesn't answer. Restart the machine if this lasts.",
      };
    case "ServerCpu":
      return {
        title: `${machine} is very busy`,
        text: `Its processor is at ${Math.round(alert.data.percentage)}%.`,
      };
    case "ServerMem":
      return {
        title: `Memory is running out on ${machine}`,
        text: used(alert.data),
      };
    case "ServerDisk":
      return {
        title: `Space is running out on ${machine}`,
        // Komodo counts in steps of 1024, and disks are sold in steps of 1000.
        text: used(alert.data, 1024 ** 3 / 1000 ** 3),
      };
    case "ServerVersionMismatch":
      return {
        title: `Komodo needs an update on ${machine}`,
        text: `It has version ${alert.data.server_version} there and ${alert.data.core_version} elsewhere.`,
      };
    case "StackUnhealthy":
    case "ContainerUnhealthy": {
      const name =
        names.apps.get(target.id)?.name ?? readableName(alert.data.name);
      const services = "services" in alert.data ? alert.data.services : [];
      return {
        title: `${name} isn't healthy`,
        text:
          services.length > 0
            ? `${services.length === 1 ? "This part isn't" : "These parts aren't"} healthy: ${services.join(", ")}. The logs may say why.`
            : "It runs, but not as it should. Its logs may say why.",
      };
    }
    case "SwarmUnhealthy":
      return {
        title: `Some apps on ${readableName(alert.data.name)} don't run as planned`,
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

function used(
  { used_gb, total_gb }: { used_gb: number; total_gb: number },
  scale = 1,
) {
  const total = total_gb * scale;
  const size =
    total < 1000
      ? `${Math.round(total)} GB`
      : `${Number((total / 1000).toFixed(1))} TB`;
  return `${Math.round((used_gb / total_gb) * 100)}% of ${size} is used.`;
}
