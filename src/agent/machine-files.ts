import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { secretsFile } from "../config/app.ts";
import { machineFile } from "../config/check-repo.ts";
import { ConfigRepo } from "./apps/config-repo.ts";
import { layoutOf } from "./apps/layout.ts";
import { Secrets } from "./apps/secrets.ts";
import { upperFirst } from "../core/change-words.ts";
import { MachineProblem } from "./machine/types.ts";
import type { Run } from "./run.ts";
import { AgentProblem } from "./system.ts";

export type MachineFiles = {
  toml: string;
  secrets: Record<string, string>;
  /** Why the secrets can't be read. */
  problem?: string;
};

/**
 * Reads machine.toml and the secrets next to it, from the copy of the config repo on this machine. So it
 * also works without a network.
 */
export async function readMachineFiles({
  run,
  root,
  machine,
  keyFile,
  temporary,
}: MachineFilesOptions): Promise<MachineFiles> {
  const repo = new ConfigRepo({ run, folder: layoutOf(root).repo, url: "" });
  const commit = await repo.head();
  if (!commit) {
    throw new MachineProblem("This machine hasn't read the config repo yet.");
  }
  const toml = await repo.text(commit, `${machine}/${machineFile}`);
  // An empty one would mean that everything has to go.
  if (toml === undefined) {
    throw new MachineProblem(
      `Git has no ${machine}/${machineFile}, so this machine stays as it is.`,
    );
  }
  const encrypted = await repo.text(commit, `${machine}/${secretsFile}`);
  if (encrypted === undefined) return { toml, secrets: {} };

  await mkdir(temporary, { recursive: true, mode: 0o700 });
  const file = join(temporary, `machine-${randomUUID()}.env`);
  try {
    await writeFile(file, encrypted, { mode: 0o600 });
    const name = `the ${secretsFile} of this machine`;
    const values = await new Secrets({ run, keyFile }).values(file, name);
    const secrets = Object.entries(values).flatMap(([key, value]) =>
      typeof value === "string" ? [[key, value]] : [],
    );
    return { toml, secrets: Object.fromEntries(secrets) };
  } catch (error) {
    if (!(error instanceof AgentProblem)) throw error;
    // Most settings need no secret.
    return { toml, secrets: {}, problem: upperFirst(error.message) };
  } finally {
    await rm(file, { force: true });
  }
}

export type MachineFilesOptions = {
  run: Run;
  /** The folder of the agent. */
  root: string;
  /** The name of the folder of this machine in the config repo. */
  machine: string;
  /** The age key of this machine. */
  keyFile: string;
  /** For a moment, the encrypted secrets are there. */
  temporary: string;
};
