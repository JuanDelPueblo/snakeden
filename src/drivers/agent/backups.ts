import { randomUUID } from "node:crypto";
import type {
  AppsState,
  BackupsState,
  Job,
  Request,
} from "../../agent/protocol.ts";
import { machineFormat } from "../../config/machine.ts";
import { backupSecretsFile, rcloneFile } from "../../config/backup.ts";
import {
  type BackupsDriver,
  gitFile,
  Problem,
  type Progress,
} from "../../core/drivers.ts";
import type {
  BackupItem,
  BackupTarget,
  MachineBackups,
} from "../../core/types.ts";
import { requireSingle } from "./alerts.ts";
import type { Place } from "./apps.ts";
import type { Link } from "./link.ts";
import { machineFile } from "./machines-driver.ts";
import type { Found } from "./own-alerts.ts";
import { longestMs, type Pace } from "./pace.ts";
import { itemId, readItemId } from "./report.ts";

type ReportedTarget = BackupsState["targets"][number];

const kinds: Record<ReportedTarget["kind"], BackupTarget["kind"]> = {
  rclone: "cloud",
  rest: "server",
  folder: "folder",
  disk: "disk",
};
/** Translates what the agent says about its backups into what the den shows. */
export function describeBackups(
  { machine }: Pick<Place, "machine">,
  state: BackupsState,
  /** The names of those that are open. */
  pools: string[],
  apps: AppsState | undefined,
): MachineBackups {
  const { id: machineId } = machine;
  const { problem, targets, items, vms, hasPassword, disks } = state;
  return {
    ...{ id: machineId, machineId, hasPassword, disks, pools },
    ...(problem && { problem }),
    targets: targets.map((target) => describeTarget(machineId, target)),
    items: [
      ...items.map((one): BackupItem => {
        const { item, name, backups, ...rest } = one;
        const isHere =
          item.kind === "app" && apps?.apps.some(({ id }) => id === item.app);
        return {
          ...{ id: itemId(item), kind: item.kind, name },
          ...(isHere && { appId: `${machineId}/${item.app}` }),
          copies: backups,
          ...(rest.isLeftOut && { isLeftOut: true }),
          ...(rest.problem && { problem: rest.problem }),
          ...(rest.note && { note: rest.note }),
        };
      }),
      ...vms.map(({ name, goodAt, problem }): BackupItem => ({
        ...{ id: `vm:${name}`, kind: "vm", name },
        copies: [{ target: "Another pool", ...(goodAt && { at: goodAt }) }],
        ...(problem && { problem }),
      })),
    ],
  };
}

function describeTarget(
  machineId: string,
  { last, alerts, kind, ...target }: ReportedTarget,
): BackupTarget {
  return {
    ...target,
    id: `${machineId}/${target.name}`,
    kind: kinds[kind],
    last: last && {
      ...{ at: last.endedAt, succeeded: last.succeeded },
      ...(last.interrupted && { interrupted: true }),
      ...(last.message && { message: last.message }),
    },
    problems: alerts,
  };
}

const titles: Record<
  ReportedTarget["alerts"][number]["kind"],
  (target: string, machine: string) => string
> = {
  late: (target, machine) => `Backups of ${machine} to ${target} are late`,
  failed: (target, machine) =>
    `The backup of ${machine} to ${target} doesn't work`,
  damaged: (target, machine) =>
    `Backups of ${machine} in ${target} are damaged`,
  test: (target, machine) =>
    `A backup of ${machine} in ${target} couldn't be restored`,
  away: (target, machine) => `Plug ${target} into ${machine} for a backup`,
  clock: (target, machine) =>
    `Backups of ${machine} in ${target} have a wrong date`,
};

/** What is wrong with the backups. Before the first target is set up, nothing is. */
export function aboutBackups(
  { name: machine }: { name: string },
  { targets, items, vms, problem }: BackupsState,
): Found[] {
  const shared = { isAboutStorage: true, isAboutBackups: true as const };
  const found: Found[] = targets.flatMap(({ name, alerts }) =>
    alerts.map(({ kind, text }) => ({
      ...{ key: `backup/${kind}/${name}`, ...shared },
      level: kind === "damaged" ? ("critical" as const) : ("warning" as const),
      ...{ title: titles[kind](name, machine), text },
      ...(kind === "away" && {
        endTitle: `${name} doesn't have to be plugged into ${machine} anymore`,
      }),
    })),
  );
  if (problem) {
    found.push({
      ...{ key: "backup/settings", level: "warning", ...shared },
      ...{ title: `Some backups of ${machine} are missing`, text: problem },
    });
  }
  if (targets.length > 0) {
    const without = items.filter(
      ({ isLeftOut, backups, problem }) =>
        !isLeftOut && (backups.length === 0 || problem !== undefined),
    );
    const [first, second] = without;
    if (first) {
      found.push({
        ...{ key: "backup/without", level: "warning", ...shared },
        title: second
          ? `${without.length} things on ${machine} have no backup`
          : `${first.name} on ${machine} has no backup`,
        ...(!second && first.problem && { text: first.problem }),
      });
    }
  }
  for (const { name, problem } of vms) {
    if (!problem) continue;
    found.push({
      ...{ key: `backup/vm/${name}`, level: "warning", ...shared },
      title: `The backup of the VM ${name} on ${machine} doesn't work`,
      text: problem,
    });
  }
  return found;
}

type Actions = Omit<BackupsDriver, "id" | "name" | "run">;

/** What the den does with the backups of one machine, through its agent. */
export function agentBackups(link: Link, place: Place, pace: Pace): Actions {
  const { name: machine } = link;

  function nameOf(targetId: string): string {
    const target = link.backups?.targets.find(
      ({ name }) => targetId === `${link.id}/${name}`,
    );
    if (!target) throw new Problem("Backups don't go there anymore.", 404);
    return target.name;
  }
  const quick = (late: string) => ({
    ...{ limitMs: pace.quickMs, late, awayMs: pace.graceMs },
  });

  function requireVmRecovery() {
    if (!link.own?.look) throw link.silent();
    if ((link.own.look.format ?? 1) < machineFormat) {
      throw new Problem(
        `Update SnakeDen's program on ${machine} first, on the page of the machine.`,
        409,
      );
    }
  }

  async function carryOut(request: Request, progress: Progress) {
    requireSingle(link);
    let last: string | undefined;
    const options = {
      onStep(title: string, recovery?: Job["recovery"]) {
        if (title === last && !recovery) return;
        last = title;
        progress.step(title, recovery && { recovery });
      },
      onNote: (note: string) => progress.step(note),
      limitMs: longestMs,
      late: `${machine} still hasn't finished. Check the machine.`,
      awayMs: pace.awayMs,
    };
    const id = randomUUID();
    progress.continues?.(id);
    await link.request(request, options, id).done;
  }
  const file = (name: string) =>
    gitFile(place.repo ?? "", "main", `${link.id}/${name}`);

  return {
    backUp: (id, progress) =>
      carryOut({ kind: "back-up", target: nameOf(id) }, progress),
    checkBackups: (id, progress) =>
      carryOut({ kind: "check-backups", target: nameOf(id) }, progress),
    repairBackups: (id, progress) =>
      carryOut({ kind: "repair-backups", target: nameOf(id) }, progress),
    testRestore: (id, progress) =>
      carryOut({ kind: "test-restore", target: nameOf(id) }, progress),
    restoreMachine: (id, progress) =>
      carryOut({ kind: "restore-machine", target: nameOf(id) }, progress),
    removeFutureBackups: (id, backups, progress) =>
      carryOut(
        { kind: "remove-future-backups", target: nameOf(id), backups },
        progress,
      ),
    restoreFiles: ({ target, backup, path }, progress) =>
      carryOut(
        { kind: "restore-files", target: nameOf(target), backup, path },
        progress,
      ),
    restoreApp: ({ name: app }, { target, ...from }, progress) =>
      carryOut(
        { kind: "restore-app", app, target: nameOf(target), ...from },
        progress,
      ),

    async listVmCopies(_, name) {
      requireVmRecovery();
      const { listed } = await link.ask(
        { kind: "list-vm-copies", vm: name },
        "vm-copies",
        quick(
          `Looking at the copies of ${name} takes too long. Try again in a few minutes.`,
        ),
      );
      return listed;
    },

    async restoreVmCopy(_, name, request, progress) {
      requireVmRecovery();
      await carryOut(
        { kind: "restore-vm-copy", vm: name, ...request },
        progress,
      );
    },

    async stopBackup(id) {
      requireSingle(link);
      await link.request(
        { kind: "stop-backup", target: nameOf(id) },
        quick(`${machine} is still stopping it. Look again in a moment.`),
      ).done;
    },

    async listBackups(_, id) {
      const item = readItemId(id);
      if (!item) throw new Problem("No backups found under this name.", 404);
      const { listed } = await link.ask(
        { kind: "list-backups", item },
        "listed-backups",
        quick(
          "Looking at the backups takes too long. Try again in a few minutes.",
        ),
      );
      const targetOf = (name: string) => `${link.id}/${name}`;
      return {
        backups: listed.targets
          .flatMap(({ target, backups }) =>
            backups.map(({ isIncomplete, isFromFuture, ...backup }) => ({
              ...{ ...backup, target: targetOf(target), item: id },
              ...(isIncomplete && { isIncomplete: true as const }),
              ...(isFromFuture && { isFromFuture: true as const }),
            })),
          )
          .toSorted((a, b) => b.at.localeCompare(a.at)),
        problems: listed.targets.flatMap(({ target, problem }) =>
          problem ? [{ target: targetOf(target), text: problem }] : [],
        ),
      };
    },

    async browseBackup(target, backup, path) {
      const { listed } = await link.ask(
        { kind: "browse-backup", target: nameOf(target), backup, path },
        "backup-entries",
        quick(
          "Looking at the backups takes too long. Try again in a few minutes.",
        ),
      );
      return listed;
    },

    async sealBackupSecrets(_, secrets) {
      requireSingle(link);
      // Git may have more by now than the machine has seen.
      await askGit();
      const sealed = await link.ask(
        { kind: "seal-backup", ...secrets },
        "sealed-backup",
        quick(`${machine} hasn't encrypted this. Try again.`),
      );
      return {
        files: [
          ...(sealed.rclone
            ? [{ file: file(rcloneFile), text: sealed.rclone }]
            : []),
          ...(sealed.secrets
            ? [{ file: file(backupSecretsFile), text: sealed.secrets }]
            : []),
        ],
        ...(sealed.remote && { remote: sealed.remote }),
      };
    },

    machineFile: () => machineFile(place),

    async waitForTarget(id) {
      const end = performance.now() + pace.arrivalMs;
      const isThere = () =>
        link.backups?.targets.some(({ name }) => id === `${link.id}/${name}`);
      for (;;) {
        await askGit();
        if (isThere()) return;
        if (performance.now() > end) {
          throw new Problem(
            `Git has the settings, but ${machine} doesn't see them yet. They come by themselves in a few minutes.`,
            504,
          );
        }
        await Bun.sleep(pace.askMs);
      }
    },
  };

  async function askGit(): Promise<void> {
    await link.request(
      { kind: "check-apps" },
      quick(`${machine} is still asking Git. Try again in a moment.`),
    ).done;
  }
}
