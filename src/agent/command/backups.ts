import type { ListedBackups } from "../backup-shapes.ts";
import type { BackupsState } from "../protocol.ts";
import { AgentProblem } from "../system.ts";
import { carryOut, type Options } from "./apps.ts";
import { sizeWords, table, timeWords } from "./table.ts";

async function requireBackups({ client }: Options): Promise<BackupsState> {
  const { backups } = await client.requireState();
  if (backups) return backups;
  throw new AgentProblem("The backups are still being looked at. Try again.");
}

type Listed = ListedBackups["targets"][number]["backups"][number] & {
  target: string;
};

/** The backups of an app in all places, newest first. */
async function listOf(options: Options, app: string): Promise<Listed[]> {
  const { targets } = await options.client.backups(app);
  for (const { target, problem } of targets) {
    if (problem) options.terminal.error(`${target}: ${problem}`);
  }
  return targets
    .flatMap(({ target, backups }) =>
      backups.map((backup) => ({ ...backup, target })),
    )
    .toSorted((a, b) => b.at.localeCompare(a.at));
}

/** Shows how all backups are, or those of one app. */
export async function showBackups(
  options: Options,
  app?: string,
): Promise<number> {
  const { terminal, json } = options;
  if (app) {
    const all = await listOf(options, app);
    if (json) terminal.out(JSON.stringify(all));
    else if (all.length === 0) terminal.out(`${app} has no backups.`);
    else {
      terminal.out(tableOf(all));
      terminal.out(`\nTo restore one: snakeden restore ${app} <id>`);
    }
    return 0;
  }
  const state = await requireBackups(options);
  if (json) {
    terminal.out(JSON.stringify(state));
    return 0;
  }
  const { problem, targets, items, vms } = state;
  if (problem) terminal.error(problem);
  if (targets.length === 0 && vms.length === 0) {
    terminal.out(
      "Nothing is backed up. Set it up in the app, or in machine.toml.",
    );
    return 0;
  }
  const rows = targets.map(
    ({ name, kind, busy, goodAt, nextAt, bytes, last }) => [
      name,
      busy ? busy.step : last && !last.succeeded ? "Failed" : "",
      goodAt ? timeWords(goodAt) : "Never",
      nextAt ? timeWords(nextAt) : kind === "disk" ? "When plugged in" : "",
      bytes === undefined ? "" : sizeWords(bytes),
    ],
  );
  const without = items.flatMap(({ item, name, backups, isLeftOut }) =>
    isLeftOut || backups.some(({ at }) => at)
      ? []
      : item.kind === "app"
        ? item.app
        : name,
  );
  const parts = [
    table([["TARGET", "NOW", "LAST GOOD", "NEXT", "SIZE"], ...rows]),
    vms.length > 0 &&
      table([
        ["VM", "LAST GOOD", "NEXT"],
        ...vms.map(({ name, goodAt, nextAt }) => [
          ...[name, goodAt ? timeWords(goodAt) : "Never"],
          nextAt ? timeWords(nextAt) : "",
        ]),
      ]),
    without.length > 0 && `Without a backup: ${without.join(", ")}`,
    [
      ...targets.flatMap(({ alerts }) => alerts.map(({ text }) => text)),
      ...items.flatMap(({ name, problem }) =>
        problem ? `${name}: ${problem}` : [],
      ),
      ...vms.flatMap(({ name, problem }) =>
        problem ? `${name}: ${problem}` : [],
      ),
    ].join("\n"),
  ];
  terminal.out(parts.filter(Boolean).join("\n\n"));
  return 0;
}

const tableOf = (all: Listed[]) =>
  table([
    ["ID", "FROM", "TARGET", "SIZE", ""],
    ...all.map(({ id, at, target, bytes, isIncomplete }) => [
      ...[id.slice(0, 8), timeWords(at), target],
      bytes === undefined ? "" : sizeWords(bytes),
      isIncomplete ? "Some files are missing" : "",
    ]),
  ]);

/** The one with this name, or the only one. */
function targetOf({ targets }: BackupsState, name: string | undefined) {
  const [only, second] = targets;
  const found = name
    ? targets.find((one) => one.name.toLowerCase() === name.toLowerCase())
    : !second && only;
  if (found) return found.name;
  const names = targets.map((one) => `"${one.name}"`).join(", ");
  throw new AgentProblem(
    targets.length === 0
      ? "Backups go nowhere yet. Set them up in the app, or in machine.toml."
      : `Name one of these: ${names}.`,
  );
}

export async function backUpNow(
  options: Options,
  name: string | undefined,
): Promise<number> {
  const target = targetOf(await requireBackups(options), name);
  return await carryOut(
    options,
    { kind: "back-up", target },
    `Everything is backed up to ${target}.`,
  );
}

/** Restores the data of an app, or lists what there is. */
export async function restoreApp(
  options: Options,
  app: string,
  id: string | undefined,
  { isOld, isSure }: { isOld: boolean; isSure: boolean },
): Promise<number> {
  if (!id) return await showBackups(options, app);
  const fitting = (await listOf(options, app)).filter((one) =>
    one.id.startsWith(id),
  );
  const [backup, second] = fitting;
  if (!backup || second) {
    throw new AgentProblem(
      `${app} has ${backup ? "several backups" : "no backup"} called ${id}. "snakeden backups ${app}" lists them.`,
    );
  }
  const request = {
    ...{ kind: "restore-app" as const, app, target: backup.target },
    ...({ backup: backup.id, version: isOld ? "then" : "now" } as const),
  };
  const done = `${app} has its data from ${timeWords(backup.at)}. "snakeden undo ${app}" lists the way back.`;
  let asks: string | undefined;
  const first = await carryOut(options, request, done, (job) => {
    asks = job.asks;
    return isSure && asks !== undefined;
  });
  if (first === 0 || !asks) return first;
  if (!isSure) {
    options.terminal.error("To restore it anyway, add --anyway.");
    return first;
  }
  return await carryOut(options, { ...request, accepts: asks }, done);
}

/** For a machine that was installed anew. */
export async function restoreAll(
  options: Options,
  name: string | undefined,
): Promise<number> {
  const target = targetOf(await requireBackups(options), name);
  return await carryOut(
    options,
    { kind: "restore-machine", target },
    "Every app is there.",
  );
}
