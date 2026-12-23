import type { OwnState, Report } from "../../agent/protocol.ts";
import { registryTodo } from "../../agent/token-ends.ts";
import { aboutTokenEnd } from "../../config/token-end.ts";
import { upperFirst } from "../../core/change-words.ts";
import type { Alert, Level, Pool } from "../../core/types.ts";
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
    ...aboutShares(name, own),
    ...own.snapshots.flatMap(({ dataset, schedule, problem }) =>
      problem && !isOnMissing(dataset, own)
        ? {
            key: `snapshot/${dataset} ${schedule}`,
            level: "warning" as const,
            isAboutStorage: true,
            title: `${name} couldn't save the state of ${dataset}`,
            text: problem,
          }
        : [],
    ),
    ...aboutDns(id, name, own.dns),
    ...(own.tokens ?? []).flatMap((one) => {
      const found = aboutTokenEnd(one, registryTodo(id), now);
      if (!found) return [];
      const title = `${found.title} on ${name}`;
      return { ...found, title, key: `token/${one.name}` };
    }),
    ...(own.untestedDisks ?? []).map(({ id: diskId, name: disk, problem }) => ({
      key: `untested/${diskId}`,
      level: "warning" as const,
      ...{ isAboutStorage: true, diskId },
      title: `Disk ${disk} in ${name} hasn't tested itself for long`,
      text: problem ?? "Start a test on the page of the machine.",
    })),
    ...aboutVms(id, name, own.vms),
    ...aboutNews(id, name, own.news, report, pools, now),
  ];
}

function aboutUps(machine: string, ups: OwnState["ups"]): Found[] {
  if (!ups) return [];
  const { power, isLow, needsNewBattery, since, runtimeSeconds } = ups;
  const found: Found[] = [];
  if (ups.problem) {
    found.push({
      key: "ups/silent",
      level: "warning",
      title: `The UPS of ${machine} doesn't answer`,
      text: "Check its USB cable.",
    });
  }
  if (power === "battery") {
    const minutes = Math.round((runtimeSeconds ?? 0) / 60);
    const lasts = `It lasts about ${minutes} more ${minutes === 1 ? "minute" : "minutes"}.`;
    found.push({
      key: "ups/power",
      level: isLow ? "critical" : "warning",
      title: isLow
        ? `The battery of ${machine} is almost empty`
        : `${machine} runs on battery`,
      text: isLow
        ? "It shuts down in a moment."
        : minutes > 0
          ? lasts
          : undefined,
      since,
    });
  }
  if (needsNewBattery) {
    found.push({
      key: "ups/battery",
      level: "warning",
      title: `The UPS of ${machine} needs a new battery`,
      text: "Without one, it can't keep the machine running.",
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
      ? "It had shut down because its UPS was almost empty."
      : "It had gone off without shutting down, for example because of a power cut.";
  const missing = [...missingApps, ...missingVms.map((vm) => `the VM ${vm}`)];
  const count = (number: number, one: string) =>
    number === 0 ? [] : `${number} ${number === 1 ? one : `${one}s`}`;
  const running = [count(apps, "app"), count(vms, "VM")].flat().join(" and ");
  if (missing.length > 0) {
    return [
      {
        ...{ key: `comeback/${at}`, level: "warning", since: at },
        title: `Not everything on ${machine} came back after an outage`,
        text: `${why} ${upperFirst(together.format(missing))} ${missing.length === 1 ? "doesn't" : "don't"} run.`,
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
function aboutShares(machine: string, own: OwnState): Found[] {
  const off = [
    ...own.shares.map(({ name, path, problem }) => ({ name, path, problem })),
    ...own.exports.map(({ path, problem }) => ({ name: path, path, problem })),
  ].filter(
    ({ path, problem }) =>
      problem && !isOnMissing(path.replace("/mnt/", ""), own),
  );
  return [...Map.groupBy(off, ({ problem }) => problem!)].map(
    ([problem, all]) => ({
      key: `shares/${problem}`,
      level: "warning",
      isAboutStorage: true,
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
      ...{ key: "dns", level: "critical", appId: `${machineId}/${dns.app}` },
      title: `${dns.name} on ${machine} doesn't answer`,
      text: "Until it does, devices at home can't find websites or your apps. Look at the app, or restart it.",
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
  const words = {
    failed: { is: "has failed", text: "Stop it and start it again." },
    missing: { is: "is gone", text: "Its disk is still there." },
  };
  return vms.flatMap((vm) => {
    const { name, state, problem } = vm;
    if (state !== "failed" && state !== "missing") return [];
    const { is, text } = words[state];
    return {
      key: `vm/${name}`,
      level: "warning",
      vmId: vmIdOf(machineId, vm),
      title: `VM ${name} on ${machine} ${is}`,
      text: problem ?? text,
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
