import {
  type AppsDriver,
  type BackupsDriver,
  type DriverUpdate,
  type MachinesDriver,
  gitFile,
  type Report as Tell,
  type VmsDriver,
} from "../../core/drivers.ts";
import { alertsOf, copiedProblem, withLevels } from "./alerts.ts";
import { agentApps, agentDns } from "./apps-driver.ts";
import { describeApps, type Place } from "./apps.ts";
import { agentDetails } from "./connection.ts";
import { agentBackups, describeBackups } from "./backups.ts";
import { aboutGit, mistakesOfMachine } from "./git-alerts.ts";
import type { Link } from "./link.ts";
import { agentMachine, agentVms } from "./machines-driver.ts";
import type { Pace } from "./pace.ts";
import type { FindNewest, FindRelease } from "./releases.ts";
import { describeOwn, describeSelf, missingPools } from "./own.ts";
import { loadsOf, poolsOf, systemOf, withParts } from "./report.ts";

type MachinePart = NonNullable<DriverUpdate["machines"]>[number];

/** Tells the den what the agent of one machine reports. */
export function agentDriver(
  link: Link,
  findRelease: FindRelease,
  pace: Pace,
  config: { repo?: string; ownBootId?: string; findNewest?: FindNewest },
  /** Called again with the same answer when it hasn't changed. */
  onAnswer: (answers: boolean) => void,
): AppsDriver & VmsDriver & BackupsDriver & MachinesDriver {
  const { id: machineId, name } = link;
  const id = `agent:${machineId}`;
  const findAlerts = alertsOf(id, link);

  /** The den shows this for as long as the machine is silent. */
  let last: MachinePart = { id: machineId };
  /** When it was last heard from. Unknown to a den that has just started. */
  let heardAt: string | undefined;
  /** One for all, because it's the same for as long as the machine runs. */
  const place: Place = {
    machine: { id: machineId, name },
    repo: config.repo,
    hasDen: false,
  };

  function show(tell: Tell): void {
    const { report, isCopied, own, backups } = link;
    if (!report) return;
    heardAt = new Date().toISOString();
    place.hasDen = report.bootId === config.ownBootId;
    const known = poolsOf(machineId, report, own);
    const pools = own
      ? [...missingPools(machineId, own, known), ...known]
      : known;
    const alerts = findAlerts(
      ...([report, pools, isCopied, link.apps?.apps, own, backups] as const),
      link.apps && aboutGit(place, link.apps),
    );
    const parts = own && describeOwn(machineId, own);
    // The way to the backups is there, so a machine that can make some has it too.
    const hasStorage =
      backups ||
      pools.length > 0 ||
      parts?.shares.length ||
      parts?.snapshots.length;
    const { secretsKey, keyInGit } = link.apps ?? {};
    const mistakes = link.apps ? mistakesOfMachine(place, link.apps) : [];
    // The system around a container looks after its disks, shares and VMs itself.
    const canChange =
      own && config.repo && report.host !== "container"
        ? (true as const)
        : undefined;
    // A container can't replace itself, and nobody can prove a program without a signature.
    const canUpdateItself =
      report.host !== "container" && findRelease(report) !== undefined;
    const newest =
      report.host && !canUpdateItself ? config.findNewest?.(report) : undefined;
    last = {
      id: machineId,
      ...(config.repo &&
        secretsKey &&
        (keyInGit === "no" || keyInGit === "other") && {
          missingKey: {
            file: gitFile(config.repo, "main", ".sops.yaml"),
            publicKey: secretsKey,
            hasOther: keyInGit === "other",
          },
        }),
      ...(mistakes.length > 0 && { mistakesInGit: mistakes }),
      startedAt: report.startedAt,
      ...(report.tellsUsage && { tellsLoad: true }),
      capabilities: [
        ...(link.apps ? (["apps"] as const) : []),
        ...(hasStorage ? (["storage"] as const) : []),
        ...(parts?.vms.length || (canChange && pools.length > 0)
          ? (["vms"] as const)
          : []),
      ],
      ...(canChange && { canChange }),
      ...(own && describeSelf(machineId, own)),
      system: {
        ...systemOf(report, {
          ...(canUpdateItself && { agentUpdate: true }),
          ...(newest !== undefined && { newerAgent: `0.1.${newest}` }),
          problem: isCopied ? copiedProblem(name) : undefined,
        }),
        fileSystems: withParts(
          withLevels(report, alerts),
          link.apps?.apps,
          own?.vms,
        ),
      },
    };
    tell({
      connection: {
        state: "connected",
        ...(own?.tokens && { tokens: own.tokens }),
      },
      machines: [{ ...last, online: true }],
      pools,
      alerts,
      ...parts,
      ...(backups && {
        backups: [
          describeBackups(
            ...([place, backups] as const),
            pools
              .filter(({ condition }) => condition !== "failed")
              .map(({ name }) => name),
            link.apps,
          ),
        ],
      }),
      ...(link.apps && describeApps(place, link.apps, report.jobs, own)),
      ...loadsOf(machineId, link),
    });
    onAnswer(true);
  }

  return {
    ...agentApps(link, place, pace),
    ...agentVms(link, pace),
    ...agentDns(link, pace),
    ...agentBackups(link, place, pace),
    ...agentMachine(link, place, pace),
    id,
    name: `Apps and system of ${name}`,
    isMachine: true,
    details: agentDetails(link, findRelease, pace),
    run(tell, signal) {
      const { promise, resolve } = Promise.withResolvers<void>();
      const failLater = (ms: number) =>
        setTimeout(() => {
          link.usage = undefined;
          tell({
            connection: {
              state: "failed",
              problem: `${name} doesn't answer.`,
              advice: "Restart the machine.",
            },
            machines: [{ ...last, online: false, offlineSince: heardAt }],
            // When it's back, the numbers from before say nothing.
            loads: [],
          });
          onAnswer(false);
        }, ms);
      tell({ connection: { state: "connecting" } });
      let failing: Timer | undefined;
      if (link.isReady) show(tell);
      else failing = failLater(pace.firstMs);

      const stop = link.listen((event) => {
        // What it says about its apps can come before its first report.
        if (event !== "report" && event !== "lost" && !link.isReady) return;
        clearTimeout(failing);
        if (event === "lost") failing = failLater(pace.graceMs);
        else if (event === "usage") {
          // Nothing else has changed, and this comes every few seconds.
          tell(loadsOf(machineId, link));
        } else show(tell);
      });
      const end = () => {
        stop();
        clearTimeout(failing);
        resolve();
      };
      if (signal.aborted) end();
      else signal.addEventListener("abort", end, { once: true });
      return promise;
    },
  };
}
