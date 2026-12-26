import type { Pool } from "./types.ts";

/** Two servers can use the same pool and disk names. Identify the machine before giving repair advice. */
export function poolProblem(
  pool: Pick<Pool, "problem" | "name">,
  machine: string,
): string {
  return `${machine} · ${pool.problem ?? `Pool ${pool.name} has a problem`}`;
}
