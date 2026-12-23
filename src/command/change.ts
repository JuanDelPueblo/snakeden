import { describeChange } from "../core/change-words.ts";
import { alsoInstalled } from "../core/drivers.ts";
import type { AppAction, Operation, VmAction } from "../core/types.ts";
import { CommandProblem, exits } from "./den-client.ts";
import { agree, findApp, findOne, type Options, readState } from "./options.ts";
import { changeShape } from "./shapes.ts";
import { describeConfig, findConfig, readBackups } from "./show.ts";
import { timeWords } from "../agent/command/table.ts";

/** How long a den may be away in the middle of a change. Its own update takes a few minutes. */
const awayMs = 10 * 60_000;

/** Asks for a change, shows its steps, and says how it ended. */
async function carryOut(
  options: Options,
  path: string,
  body: unknown,
): Promise<{ code: number; operation: Operation }> {
  const { client, terminal, json } = options;
  const begun = await client.post<Operation>(path, body);
  const operation = await follow(options, begun);
  const isDone = operation.status === "succeeded";
  if (json) terminal.out(JSON.stringify(changeShape(operation)));
  else if (isDone) terminal.out(`${describeChange(operation)}.`);
  else {
    const reason = operation.problem ?? operation.asks;
    terminal.error(
      [`${describeChange(operation)}.`, reason].filter(Boolean).join(" "),
    );
  }
  return { code: isDone ? 0 : exits.failed, operation };
}

async function follow(
  { client, terminal, json }: Options,
  begun: Operation,
): Promise<Operation> {
  let last = begun;
  let shown = 0;
  let lostAt: number | undefined;
  const tell = (operation: Operation) => {
    last = operation;
    for (const { title } of operation.steps.slice(shown)) {
      if (!json) terminal.error(title);
    }
    shown = Math.max(shown, operation.steps.length);
  };
  tell(begun);
  for (;;) {
    try {
      const done = await client.watch((state) => {
        lostAt = undefined;
        const now = state.operations?.find(({ id }) => id === begun.id);
        // The state only has the newest changes.
        if (!now) return state.operations && "look in the history";
        tell(now);
        return now.status === "running" ? undefined : now;
      });
      if (typeof done === "object") return done;
      if (done) {
        const found = await findInHistory();
        if (found && found.status !== "running") return found;
      }
    } catch (error) {
      if (!(error instanceof CommandProblem)) throw error;
      if (error.exitCode !== exits.noAnswer) throw error;
      const now = performance.now();
      if (lostAt === undefined) {
        lostAt = now;
        terminal.error("The den doesn't answer. Waiting for it.");
      }
      if (now - lostAt > awayMs) {
        throw new CommandProblem(
          `${client.address} doesn't answer anymore. "${last.title}" may still go on. "snakeden activity" shows how it went.`,
          exits.noAnswer,
        );
      }
    }
    await Bun.sleep(1000);
  }

  async function findInHistory() {
    const { kind, id } = begun.target;
    const { operations } = await client.get<{ operations: Operation[] }>(
      "/api/operations",
      { kind, target: id },
    );
    return operations.find((one) => one.id === begun.id);
  }
}

export async function changeApp(
  options: Options,
  action: Exclude<AppAction, "update">,
  name: string,
): Promise<number> {
  const app = findApp(await readState(options), name);
  // The den refuses when Git has something else by now.
  const otherChanges = alsoInstalled(app, action)?.id;
  const body = { id: app.id, action, otherChanges };
  return (await carryOut(options, "/api/apps/action", body)).code;
}

export async function updateApp(
  options: Options,
  name: string,
): Promise<number> {
  const { terminal, json } = options;
  const app = findApp(await readState(options), name);
  const next = app.updates?.find(({ problem }) => problem === undefined);
  if (!next && !app.updateAvailable) {
    const held = app.updates?.find(({ problem }) => problem);
    if (held) {
      throw new CommandProblem(
        `${app.name} can't be updated yet. ${held.problem}`,
      );
    }
    const says = `${app.name} is up to date.`;
    if (json) terminal.out(JSON.stringify({ status: "succeeded", note: says }));
    else terminal.out(says);
    return 0;
  }
  if (!json) {
    for (const { service, from, to } of next?.changes ?? []) {
      terminal.error(`${service}: ${from} -> ${to}`);
    }
    for (const { path } of app.otherChanges?.files ?? []) {
      terminal.error(`Also changed in Git: ${path}`);
    }
  }
  const body = {
    ...{ id: app.id, action: "update" },
    ...(next && { update: { id: next.id, commit: next.commit } }),
    otherChanges: app.otherChanges?.id,
  };
  return (await carryOut(options, "/api/apps/action", body)).code;
}

export async function undoApp(
  options: Options,
  name: string,
  earlier: string,
): Promise<number> {
  const app = findApp(await readState(options), name);
  const found = app.earlier?.find(({ id }) => id === earlier);
  if (!found) {
    throw new CommandProblem(
      `${app.name} has no earlier state called ${earlier}. "snakeden undo ${app.id}" lists them.`,
    );
  }
  await agree(
    options,
    `Take ${app.name} back to how it was ${timeWords(found.at)}? What it has saved since then is taken back too.`,
  );
  const body = { id: app.id, earlier, installed: app.installed };
  return (await carryOut(options, "/api/apps/undo", body)).code;
}

export async function changeVm(
  options: Options,
  action: VmAction,
  name: string,
): Promise<number> {
  const { vms } = await readState(options);
  const { id } = findOne(vms, name, { what: "VM", list: "vms" });
  return (await carryOut(options, "/api/vms/action", { id, action })).code;
}

export async function runJob(options: Options, name: string): Promise<number> {
  const { automations } = await readState(options);
  const { id } = findOne(automations, name, {
    ...{ what: "automation", list: "jobs" },
  });
  return (await carryOut(options, "/api/automations/run", { id })).code;
}

/** `name` is a machine, or one of its targets. */
export async function backUp(options: Options, name: string): Promise<number> {
  const state = await readState(options);
  const targets = state.backups.flatMap(({ targets }) => targets);
  const machine = state.machines.find(
    (one) => one.id === name || one.name.toLowerCase() === name.toLowerCase(),
  );
  const own = targets.filter(({ id }) => id.startsWith(`${machine?.id}/`));
  if (machine && own.length !== 1) {
    throw new CommandProblem(
      own.length === 0
        ? `${machine.name} has no place for backups.`
        : `Name one of these: ${own.map(({ id }) => `"${id}"`).join(", ")}.`,
      exits.wrongCommand,
    );
  }
  const { id } =
    own[0] ??
    findOne(targets, name, { what: "place for backups", list: "backups" });
  const body = { id, action: "back-up" };
  return (await carryOut(options, "/api/backups/run", body)).code;
}

export async function restoreApp(
  options: Options,
  name: string,
  given: string,
  { then, anyway }: { then: boolean; anyway: boolean },
): Promise<number> {
  const { app, machine, backups } = await readBackups(options, name);
  const [backup, other] = backups.filter(({ id }) => id.startsWith(given));
  if (!backup || other) {
    throw new CommandProblem(
      `${app} has ${backup ? "several backups" : "no backup"} called ${given}. "snakeden backups ${machine}/${app}" lists them.`,
    );
  }
  await agree(
    options,
    `Give ${app} its data from ${timeWords(backup.at)}? It takes the place of what is there now.`,
  );
  const body = {
    ...{ target: backup.target, backup: backup.id, item: `app:${app}` },
    version: then ? "then" : "now",
  };
  const path = "/api/backups/restore-app";
  const { code, operation } = await carryOut(options, path, body);
  if (!operation.asks) return code;
  if (!anyway) {
    options.terminal.error("To restore it anyway, add --anyway.");
    return code;
  }
  const accepts = operation.asks;
  return (await carryOut(options, path, { ...body, accepts })).code;
}

export async function applyConfig(
  options: Options,
  name: string | undefined,
): Promise<number> {
  const { terminal, json } = options;
  const source = findConfig(await readState(options), name);
  const { id, commit, changes } = source;
  if (changes.length === 0) {
    if (source.problem) throw new CommandProblem(source.problem);
    const says = `Everything runs as Git has it. (${source.name})`;
    if (json) terminal.out(JSON.stringify({ status: "succeeded", note: says }));
    else terminal.out(says);
    return 0;
  }
  if (!json) terminal.error(describeConfig(source));
  await agree(
    options,
    changes.length === 1
      ? "Make this change?"
      : `Make these ${changes.length} changes?`,
  );
  const seen = changes.map(({ id, kind }) => ({ id, kind }));
  const body = { id, commit: commit?.id, seen };
  return (await carryOut(options, "/api/config/apply", body)).code;
}
