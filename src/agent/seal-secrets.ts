import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { secretsFile } from "../config/app.ts";
import { readSopsRules, recipientsFor } from "../config/sops.ts";
import { ConfigRepo } from "./apps/config-repo.ts";
import { layoutOf } from "./apps/layout.ts";
import { AppProblem } from "./apps/types.ts";
import type { Run } from "./run.ts";

/**
 * Puts secrets into the file with the secrets of an app or of the machine itself, as it is in Git at a commit, and answers with
 * the encrypted text. Nothing on this machine or in Git changes. The values are in no command, because
 * everybody on the machine can read those.
 */
export async function sealSecrets(
  { run, root, machine, keyFile, publicKey, temporary }: SealOptions,
  {
    app,
    commit,
    values,
  }: {
    app?: string;
    commit: string;
    values: { name: string; value: string }[];
  },
): Promise<string> {
  if (values.length === 0) throw new AppProblem("There is nothing to encrypt.");
  const repo = new ConfigRepo({ run, folder: layoutOf(root).repo, url: "" });
  await repo.requireOnMain(commit);
  const place = app ? `${machine}/${app}` : machine;
  if (!(await repo.folderAt(commit, place))) {
    throw new AppProblem(
      app
        ? "Git doesn't have this app for this machine."
        : "Git doesn't have a folder for this machine.",
    );
  }
  const path = `${place}/${secretsFile}`;
  const before = await repo.text(commit, path);

  await mkdir(temporary, { recursive: true, mode: 0o700 });
  // `mkdtemp` makes a folder that only root can open.
  const folder = await mkdtemp(join(temporary, "seal-"));
  const file = join(folder, secretsFile);
  const sops = async (command: string[]) => {
    const types = ["--input-type", "dotenv", "--output-type", "dotenv"];
    const [verb = "", ...rest] = command;
    const { code, error } = await run(["sops", verb, ...types, ...rest], {
      environment: { SOPS_AGE_KEY_FILE: keyFile },
    });
    if (code !== 0) throw explain(error);
  };
  try {
    if (before === undefined) {
      const recipients = await recipientsOf(repo, commit, path, publicKey);
      await writeFile(file, `${values[0]!.name}=\n`);
      const to = ["--age", recipients.join(",")];
      await sops(["encrypt", ...to, "--in-place", file]);
    } else await writeFile(file, before);
    // In a plain file, SOPS would take "\\n" for a new line. This way, every value stays as it is.
    const valueFile = join(folder, "value");
    for (const { name, value } of values) {
      await writeFile(valueFile, JSON.stringify(value));
      const index = `[${JSON.stringify(name)}]`;
      await sops(["set", "--value-file", file, index, valueFile]);
    }
    return await readFile(file, "utf8");
  } finally {
    if (existsSync(folder)) await rm(folder, { recursive: true, force: true });
  }
}

/** Whoever `.sops.yaml` names for this file. */
export async function recipientsOf(
  repo: ConfigRepo,
  commit: string,
  path: string,
  publicKey: string,
): Promise<string[]> {
  const text = await repo.text(commit, ".sops.yaml");
  const read = readSopsRules(text ?? "");
  if ("mistake" in read) {
    throw new AppProblem(`.sops.yaml can't be read. ${read.mistake}`);
  }
  const recipients = recipientsFor(read.rules, path) ?? [publicKey];
  if (!recipients.includes(publicKey)) {
    throw new AppProblem(
      `.sops.yaml doesn't name the key of this machine for ${path}, so the machine couldn't open it. Add ${publicKey} there first.`,
    );
  }
  return recipients;
}

function explain(error: string): Error {
  if (/failed to get the data key/i.test(error)) {
    return new AppProblem(
      `This machine can't open ${secretsFile}. Encrypt it for the key of this machine first.`,
    );
  }
  if (/metadata not found/i.test(error)) {
    return new AppProblem(
      `${secretsFile} isn't encrypted. Encrypt it with SOPS first.`,
    );
  }
  // What SOPS says could have a part of the file in it.
  return new AppProblem(
    `SOPS can't change ${secretsFile}. It may be damaged, or somebody changed it without SOPS.`,
  );
}

export type SealOptions = {
  run: Run;
  /** The folder of the agent. */
  root: string;
  /** The name of the folder of this machine in the config repo. */
  machine: string;
  /** The age key of this machine. */
  keyFile: string;
  publicKey: string;
  /** For the moment in which the value is in a file. It should only exist in memory. */
  temporary: string;
};
