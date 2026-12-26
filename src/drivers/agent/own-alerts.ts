import type { OwnState, Report } from "../../agent/protocol.ts";
import { registryTodo } from "../../agent/token-ends.ts";
import { aboutTokenEnd } from "../../config/token-end.ts";
import { upperFirst } from "../../core/change-words.ts";
import type { Alert, Level, Pool } from "../../core/types.ts";
import { exportId, snapshotId } from "./report.ts";
import { vmIdOf } from "./own.ts";

/** What is wrong now. The key stays the same for as long as the same thing is wrong. */
export type Found = Omit<Alert, "id" | "source" | "machineId" | "since"> & {
  key: string;
  since?: string;
};

const together = new Intl.ListFormat("en-GB", { type: "conjunction" });

/** What a disk or ZFS has said once counts for this long, because nobody says when it's over. */
const newsMs = 24 * 60 * 60 * 1000;

/** Finds what is wrong with the machine itself: its UPS, what it shares and saves, its VMs and disks. */
export function aboutMachine(
  { id, name }: { id: string; name: string },
  own: OwnState,
  report: Report,
  pools: Pool[],
  now: Date,
): Found[] {
  return [
    ...aboutUps(name, own.ups),
    ...aboutComeback(name, own.comeback),
    ...aboutShares(id, name, own),
    ...own.snapshots.flatMap((snapshot) => {
      const { dataset, schedule, problem } = snapshot;
      return problem && !isOnMissing(dataset, own)
        ? {
            key: `snapshot/${dataset} ${schedule}`,
            level: "warning" as const,
            isAboutStorage: true,
            snapshotId: `${id}/${snapshotId(snapshot)}`,
            title: `${name} couldn't take a snapshot of ${dataset}`,
            text: problem,
          }
        : [];
    }),
    ...aboutDns(id, name, own.dns),
    ...(own.tokens ?? []).flatMap((one) => {
      const found = aboutTokenEnd(one, registryTodo(id), now, {
        machine: name,
      });
      return found ? { ...found, key: `token/${one.name}` } : [];
    }),
    ...(own.untestedDisks ?? []).map(({ id: diskId, name: disk, problem }) => ({
      key: `untested/${diskId}`,
      level: "warning" as const,
      ...{ isAboutStorage: true, diskId },
      title: `Disk ${disk} in ${name} hasn't been tested for long`,
      text: problem,
    })),
    ...aboutVms(id, name, own.vms),
    ...aboutNews(id, name, own.news, report, pools, now),
  ];
}

function aboutUps(machine: string, ups: OwnState["ups"]): Found[] {
  if (!ups) return [];
  const { power, isLow, needsNewBattery, since, runtimeSeconds } = ups;
  const shared = { level: "warning" as const, part: "ups" as const };
  const found: Found[] = [];
  if (ups.problem) {
    found.push({
      ...{ key: "ups/silent", ...shared },
      title: `The UPS of ${machine} doesn't answer`,
    });
  }
  if (power === "battery") {
    const minutes = Math.round((runtimeSeconds ?? 0) / 60);
    found.push({
      ...{ key: "ups/power", ...shared },
      level: isLow ? "critical" : "warning",
      title: isLow
        ? `${machine} is about to shut down on low battery`
        : minutes > 0
          ? `${machine} has ${minutes} ${minutes === 1 ? "minute" : "minutes"} left on battery`
          : `${machine} is running on battery`,
      endTitle: `${machine} is back on mains power`,
      since,
    });
  }
  if (needsNewBattery) {
    found.push({
      ...{ key: "ups/battery", ...shared },
      title: `The UPS of ${machine} needs a new battery`,
    });
  }
  return found;
}

/** Says once after an outage what became of everything. The machine leaves it out after a day. */
function aboutComeback(
  machine: string,
  comeback: OwnState["comeback"],
): Found[] {
  if (!comeback) return [];
  const { at, cause, apps, vms, missingApps, missingVms } = comeback;
  const why =
    cause === "battery"
      ? "The machine had shut down because its UPS was almost empty."
      : "The machine had gone off without shutting down, for example because of a power cut.";
  const missing = [...missingApps, ...missingVms.map((vm) => `the VM ${vm}`)];
  const count = (number: number, one: string) =>
    number === 0 ? [] : `${number} ${number === 1 ? one : `${one}s`}`;
  const running = [count(apps, "app"), count(vms, "VM")].flat().join(" and ");
  if (missing.length > 0) {
    const names = upperFirst(together.format(missing));
    const areFew = missing.length <= 2;
    const what = [
      count(missingApps.length, "app"),
      count(missingVms.length, "VM"),
    ];
    const subject = areFew ? names : what.flat().join(" and ");
    return [
      {
        ...{ key: `comeback/${at}`, level: "warning", since: at },
        title: `${subject} on ${machine} didn't come back after an outage`,
        text: areFew ? why : `${why} ${names} didn't come back.`,
      },
    ];
  }
  return [
    {
      ...{ key: `comeback/${at}`, level: "info", since: at },
      title: `${machine} is back after an outage`,
      text: [why, running && `Everything runs again: ${running}.`]
        .filter(Boolean)
        .join(" "),
    },
  ];
}

/** Whatever is on a pool that is missing has the same cause, and the pool has an alert already. */
const isOnMissing = (dataset: string, { missingPools }: OwnState) =>
  missingPools.includes(dataset.split("/")[0]!);

/** One reason, such as a locked folder, can turn many off. */
function aboutShares(
  machineId: string,
  machine: string,
  own: OwnState,
): Found[] {
  const off = [
    ...own.shares.map(({ name, path, problem }) => ({
      id: `share ${name}`,
      name,
      path,
      problem,
    })),
    ...own.exports.map((one) => ({
      id: `export ${exportId(one)}`,
      name: one.path,
      path: one.path,
      problem: one.problem,
    })),
  ].filter(
    ({ path, problem }) =>
      problem && !isOnMissing(path.replace("/mnt/", ""), own),
  );
  return [...Map.groupBy(off, ({ problem }) => problem!)].map(
    ([problem, all]) => ({
      key: `shares/${problem}`,
      level: "warning",
      isAboutStorage: true,
      shareId: `${machineId}/${all[0]!.id}`,
      title:
        all.length === 1
          ? `Share ${all[0]!.name} on ${machine} is off`
          : `${all.length} shares on ${machine} are off`,
      text: problem,
    }),
  );
}

/** Without it, nobody at home gets anywhere, and they would look for the reason elsewhere. */
function aboutDns(
  machineId: string,
  machine: string,
  dns: OwnState["dns"],
): Found[] {
  if (!dns || dns.answers) return [];
  return [
    {
      ...{ key: "dns", level: "critical", part: "dns" },
      appId: `${machineId}/${dns.app}`,
      title: `DNS at home is down, because ${dns.name} on ${machine} doesn't answer`,
    },
  ];
}

function aboutVms(
  machineId: string,
  machine: string,
  vms: OwnState["vms"],
): Found[] {
  const silent = vms.find(
    ({ state, problem }) => state === "unknown" && problem,
  );
  if (silent) {
    return [
      {
        key: "vms",
        level: "warning",
        title: `The VMs on ${machine} couldn't be loaded`,
        text: silent.problem,
      },
    ];
  }
  const words = { failed: "has failed", missing: "is gone" };
  return vms.flatMap((vm) => {
    const { name, state, problem } = vm;
    if (state !== "failed" && state !== "missing") return [];
    return {
      key: `vm/${name}`,
      level: "warning",
      vmId: vmIdOf(machineId, vm),
      title: `VM ${name} on ${machine} ${words[state]}`,
      text: problem,
    };
  });
}

/** Only what isn't known already: a disk or pool that is in a bad state has an alert of its own. */
function aboutNews(
  machineId: string,
  machine: string,
  news: OwnState["news"],
  { disks }: Report,
  pools: Pool[],
  now: Date,
): Found[] {
  // The newest comes first.
  const things = Map.groupBy(news, ({ about, name }) => `${about}/${name}`);
  return [...things].flatMap(([key, all]) => {
    const goodAt = all.findIndex(({ isGood }) => isGood);
    const urgent = (goodAt < 0 ? all : all.slice(0, goodAt)).find(
      ({ isUrgent }) => isUrgent,
    );
    if (!urgent || now.getTime() - Date.parse(urgent.at) > newsMs) return [];
    const { about, name, text, at } = urgent;
    const disk = disks.find((one) => one.name === name);
    const pool = pools.find((one) => one.name === name);
    const isKnown =
      about === "disk"
        ? disk?.condition === "failing"
        : pool && pool.condition !== "healthy";
    if (isKnown) return [];
    const level: Level = "critical";
    return {
      ...{ key: `news/${key}`, level, isAboutStorage: true, since: at },
      ...(about === "disk"
        ? {
            title: `Disk ${name} in ${machine} ${text.charAt(0).toLowerCase()}${text.slice(1)}`,
            ...(disk && { diskId: disk.id }),
          }
        : {
            title: `Pool ${name} on ${machine}: ${text}`,
            ...(pool && { poolId: `${machineId}/${name}` }),
          }),
    };
  });
}
