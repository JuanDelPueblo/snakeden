import type { DenState } from "../core/types.ts";
import { findSilent } from "../web/find-problems.ts";
import type { DenClient } from "./den-client.ts";
import { CommandProblem, exits } from "./den-client.ts";

/** What every command gets. */
export type Options = {
  client: DenClient;
  terminal: Terminal;
  json: boolean;
  /** Set for a script that has decided already. */
  yes: boolean;
  /** Hears where the home den is, each time that the main den says so. */
  noteHome?: (url: string | undefined) => void;
};

/** `error` is for what isn't part of the answer. */
export type Terminal = {
  out(text: string): void;
  error(text: string): void;
  /** Undefined when nobody can answer. */
  ask(question: string): Promise<boolean | undefined>;
};

/** How long to wait for systems that haven't said anything since the den has started. */
const patienceMs = 10_000;

type Reading = Pick<Options, "client" | "terminal" | "noteHome">;

/** What the den shows now. */
export async function readState({
  client,
  terminal,
  noteHome,
}: Reading): Promise<DenState> {
  const end = performance.now() + patienceMs;
  let last: DenState | undefined;
  const late = new AbortController();
  const timer = setTimeout(() => late.abort(), patienceMs);
  try {
    await client.watch((state) => {
      if (!state.connections || !state.apps) return undefined;
      last = state;
      const isWaiting = state.connections.some(
        (one) => one.state === "connecting" && !one.answeredAt,
      );
      return isWaiting && performance.now() < end ? undefined : true;
    }, late.signal);
  } finally {
    clearTimeout(timer);
  }
  if (!last) throw client.silent();
  // An older den says nothing about this.
  if (last.dens?.role === "main") noteHome?.(last.dens.home?.url);
  for (const { name, answeredAt } of last.connections) {
    if (!answeredAt) terminal.error(`${name}: not known yet`);
  }
  return last;
}

/**
 * The same before a change. While a machine isn't known, the same name could mean something there, and
 * nobody would find out that they have changed the wrong one.
 */
export async function readToChange(
  options: Reading,
  name: string,
): Promise<DenState> {
  const state = await readState(options);
  if (findSilent(state.connections).length === 0 || name.includes("/"))
    return state;
  throw new CommandProblem(
    `Not everything is known yet, so ${name} could be there twice. Write the machine in front, such as ${state.machines[0]?.id ?? "home-server"}/${name}.`,
  );
}

/** Asks before something that can't be undone, or not without a loss. */
export async function agree(
  { terminal, yes }: Options,
  question: string,
): Promise<void> {
  if (yes) return;
  const answer = await terminal.ask(question);
  if (answer) return;
  throw answer === undefined
    ? new CommandProblem(
        "This asks before it goes on, and nobody can answer here. Add --yes to agree.",
        exits.wrongCommand,
      )
    : new CommandProblem("Nothing has changed.");
}

type Named = { id: string; name: string };

/** Finds something by its id, by the end of it, or by its name. The machine can stay out while it's clear. */
export function findOne<T extends Named>(
  all: T[],
  given: string,
  { what, list }: { what: string; list: string },
): T {
  const wanted = given.toLowerCase();
  const steps: ((one: T) => boolean)[] = [
    ({ id }) => id.toLowerCase() === wanted,
    ({ id }) => id.toLowerCase().endsWith(`/${wanted}`),
    ({ name }) => name.toLowerCase() === wanted,
  ];
  for (const fits of steps) {
    const [found, ...others] = all.filter(fits);
    if (!found) continue;
    if (others.length === 0) return found;
    const ids = [found, ...others].map(({ id }) => id);
    throw new CommandProblem(
      `There are several: ${ids.join(", ")}. Name one of them.`,
      exits.wrongCommand,
    );
  }
  throw new CommandProblem(
    `There is no ${what} called ${given}. "snakeden ${list}" lists them.`,
  );
}

/** Those of one machine, when somebody has named one. */
export function onMachine<T extends { machineId: string }>(
  { machines }: DenState,
  all: T[],
  name: string | undefined,
): T[] {
  if (name === undefined) return all;
  const { id } = findMachine(machines, name);
  return all.filter(({ machineId }) => machineId === id);
}

export const findMachine = (machines: DenState["machines"], name: string) =>
  findOne(machines, name, { what: "machine", list: "machines" });
export const findApp = ({ apps }: DenState, name: string) =>
  findOne(apps, name, { what: "app", list: "apps" });
