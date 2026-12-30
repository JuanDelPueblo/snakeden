import { createHash } from "node:crypto";
import { type Machine, readMachine } from "../../config/machine.ts";
import {
  hasErrors,
  type Problem as Mistake,
  reportTo,
} from "../../config/problem.ts";
import {
  type Change,
  MachineProblem,
  type Planned,
  type Problem,
  type Topic,
} from "./types.ts";

/** What machine.toml says. Throws for one with a mistake, because a part of it could be missing then. */
export function requireMachine(toml: string): Machine {
  const mistakes: Mistake[] = [];
  const machine = readMachine(toml, reportTo(mistakes, "machine.toml"));
  if (!hasErrors(mistakes)) return machine;
  const { line, text } = mistakes[0]!;
  const where = line === undefined ? "" : ` in line ${line}`;
  throw new MachineProblem(
    `machine.toml has a mistake${where}, so nothing can change: ${text}`,
  );
}

type Shown = Omit<Planned, "make">;
export type Found<P extends Shown = Shown> = {
  changes: P[];
  problems: string[];
};
export type Differences<T extends Topic, P extends Shown> = {
  /** Names exactly these changes. */
  id: string;
  steps: { topic: T; planned: P }[];
  problems: Problem[];
};

/** Looks at all topics next to each other. One that fails says so, and the others go on. */
export async function lookAtTopics<T extends Topic, P extends Shown>(
  topics: readonly T[],
  looks: Record<T, () => Found<P> | Promise<Found<P>>>,
): Promise<Differences<T, P>> {
  const found = await Promise.all(
    topics.map(async (topic) => {
      try {
        return { topic, ...(await looks[topic]()) };
      } catch (error) {
        if (!(error instanceof MachineProblem)) {
          console.error(`Couldn't look at the ${topic}:`, error);
        }
        const text =
          error instanceof MachineProblem
            ? error.message
            : `Couldn't find out what differs in the ${topic} of this machine.`;
        return { topic, changes: [], problems: [text] };
      }
    }),
  );
  const steps = found.flatMap(({ topic, changes }) =>
    changes.map((planned) => ({ topic, planned })),
  );
  return {
    id: createHash("sha256").update(steps.map(exactly).join()).digest("hex"),
    steps,
    problems: found
      .flatMap(({ topic, problems }) =>
        problems.map((text) => ({ topic, text })),
      )
      // When ZFS doesn't answer, several topics say so.
      .filter(
        ({ text }, index, all) =>
          all.findIndex((one) => one.text === text) === index,
      ),
  };
}

type Step = { topic: Topic; planned: Shown & Partial<Pick<Planned, "make">> };

/** Everything that somebody agrees to with a change. */
export const exactly = ({ topic, planned }: Step) => {
  const { make: _, ...rest } = planned;
  return JSON.stringify({ topic, ...rest });
};

export const toChange = ({ topic, planned }: Step): Change => {
  const { title, details, warning } = planned;
  return {
    topic,
    title,
    ...(details && { details }),
    ...(warning && { warning }),
  };
};

const debianKeys = {
  packages: "packages",
  updates: "[updates]",
  ssh: "[ssh]",
  firewall: "[firewall]",
} as const;

/** Says that settings for Debian do nothing on a machine with another system. */
export function strangeToDebian(toml: string): Problem[] {
  const machine = readMachine(toml, () => {});
  return Object.entries(debianKeys).flatMap(([key, name]) => {
    const topic = key as keyof typeof debianKeys;
    if (machine[topic] === undefined) return [];
    const text = `${name} in machine.toml only works on a machine with Debian. Remove it.`;
    return [{ topic, text }];
  });
}
