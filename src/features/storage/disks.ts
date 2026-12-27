import type { Alert, Disk, Level, Pool, SystemDisk } from "@/core/types.ts";

export type StorageDisk = {
  disk: SystemDisk | Disk;
  /** A disk with multiple partitions has one destination for links and self-tests. */
  primary: boolean;
  pool?: Pool;
  failed: boolean;
  label: string;
  level?: Level;
  alerts: Alert[];
};

/** Use both the drive's own health and what its pool reports, even for missing drives. */
export function describeDisk(
  disk: SystemDisk | Disk,
  primary: boolean,
  alerts: Alert[],
  pool?: Pool,
): StorageDisk {
  const member = pool?.disks.find((one) => one.name === disk.name);
  const failed = member?.condition === "failed";
  const base = { disk, primary, pool, failed, alerts: [] };
  if (failed || disk.condition === "failing") {
    return { ...base, label: failed ? "Failed" : "Failing", level: "critical" };
  }
  const warnings =
    "id" in disk ? alerts.filter((one) => one.diskId === disk.id) : [];
  if (warnings.length > 0) {
    const others = warnings.filter(({ id }) => !id.includes("/hot/"));
    return {
      ...base,
      label: others.length ? "Needs attention" : "Too hot",
      level: warnings.some(({ level }) => level === "critical")
        ? "critical"
        : warnings[0]!.level,
      alerts: others,
    };
  }
  if (member?.condition === "unknown") {
    return { ...base, label: "Has errors", level: "warning" };
  }
  return {
    ...base,
    label: disk.condition === "healthy" ? "Healthy" : "Unknown",
  };
}

const urgency = ({ level }: StorageDisk) =>
  level === "critical" ? 2 : level ? 1 : 0;

export const problemsFirst = (a: StorageDisk, b: StorageDisk) =>
  urgency(b) - urgency(a);
