import type {
  Alert,
  ConfigChange,
  Share,
  SnapshotSchedule,
  Ups,
} from "../../core/types.ts";

const minute = 60_000;
const hour = 60 * minute;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

/** The next full hour, or this hour of the day. */
function nextAt(hours?: number): string {
  const next = new Date();
  if (hours === undefined) next.setHours(next.getHours() + 1, 0, 0, 0);
  else {
    next.setHours(hours, 0, 0, 0);
    if (next.getTime() < Date.now()) next.setDate(next.getDate() + 1);
  }
  return next.toISOString();
}

export function sampleShares(machineId: string): Share[] {
  const shared = (one: Omit<Share, "id" | "machineId">): Share => ({
    ...one,
    machineId,
    id: `${machineId}/${one.name ? `share ${one.name}` : `export ${[one.path, ...one.clients].join(" ")}`}`,
  });
  return [
    shared({
      ...{ name: "Photos", path: "/mnt/tank/photos" },
      ...{ clients: ["sam", "ada"], writers: ["sam", "ada"] },
    }),
    shared({
      ...{ name: "Films", path: "/mnt/tank/media/films" },
      clients: ["sam", "ada", "kids"],
      writers: ["sam", "ada"],
    }),
    shared({
      ...{ name: "Scans", path: "/mnt/tank/scans" },
      ...{ clients: ["sam"], writers: ["sam"] },
      problem: "The folder /mnt/tank/scans doesn't exist.",
    }),
    shared({
      ...{ path: "/mnt/fast/projects", clients: ["192.0.2.20"] },
      writers: ["192.0.2.20"],
    }),
  ];
}

export function sampleSnapshots(machineId: string): SnapshotSchedule[] {
  return [
    {
      id: `${machineId}/tank/photos daily`,
      ...{ machineId, folder: "tank/photos", schedule: "Every day at 03:00" },
      ...{ keep: 28, lastAt: ago(8 * hour), nextAt: nextAt(3) },
    },
    {
      id: `${machineId}/tank/documents hourly`,
      ...{ machineId, folder: "tank/documents", schedule: "Every hour" },
      ...{ keep: 48, lastAt: ago(20 * minute), nextAt: nextAt() },
    },
    {
      id: `${machineId}/fast/projects daily`,
      ...{ machineId, folder: "fast/projects", schedule: "Every day at 03:00" },
      ...{ keep: 14, lastAt: ago(8 * hour), nextAt: nextAt(3) },
    },
  ];
}

export const sampleUps = (): Ups => ({
  ...{ name: "APC Back-UPS 700", power: "battery", since: ago(4 * minute) },
  ...{ isLow: false, needsNewBattery: false },
  ...{ charge: 86, runtimeSeconds: 25 * 60, load: 23 },
});
export const calmUps = (): Ups => ({
  ...{ name: "APC Back-UPS 700", power: "outlet" },
  ...{ isLow: false, needsNewBattery: false },
  ...{ charge: 100, runtimeSeconds: 38 * 60, load: 19 },
});

export const folderAlerts = (machineId: string, source: string): Alert[] => [
  {
    ...{ id: `${source}/ups/power`, machineId, source, level: "warning" },
    part: "ups",
    title: "Home server has 25 minutes left on battery",
    endTitle: "Home server is back on mains power",
    since: ago(4 * minute),
  },
  {
    ...{ id: `${source}/shares/scans`, machineId, source, level: "warning" },
    isAboutStorage: true,
    shareId: `${machineId}/share Scans`,
    title: "Share Scans on Home server is off",
    since: ago(2 * hour),
  },
];

/** The same for a machine with Debian. */
export const debianChanges = (): ConfigChange[] => [
  {
    ...{ id: "debian 0", kind: "machine" },
    title: "Install the package restic",
  },
  {
    ...{ id: "debian 1", kind: "machine" },
    title: "Turn off SSH sign-in with a password",
    details: ["Only keys work then."],
    warning:
      "Sign in again after this and keep the changes, or they're undone.",
  },
];

/** What Git has for the machine itself. */
export const machineChanges = (): ConfigChange[] => [
  {
    ...{ id: "look 0", kind: "machine", title: "Add the user grandma" },
    details: [
      "The number of the user is 1004.",
      "Its files belong to the group family.",
    ],
  },
  {
    ...{
      id: "look 1",
      kind: "machine",
      title: "Keep snapshots of fast/home",
    },
    details: ["Every day at 03:00. The last 14 stay."],
  },
  {
    ...{ id: "look 2", kind: "machine", title: "Change the VM linux-test" },
    details: ["4 threads in place of 2"],
    warning: "linux-test restarts.",
  },
];
