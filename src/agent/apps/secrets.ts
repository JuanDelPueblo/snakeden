import { chmod, chown, lstat, mkdir, readdir, rm } from "node:fs/promises";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readEnv, writeEnv } from "../docker/env-file.ts";
import type { Run } from "../run.ts";
import { envFile } from "./layout.ts";
import { isFreeName, secretsFile, secretsFolder } from "../../config/app.ts";
import type { Plan } from "../../config/plan.ts";
import { AppProblem } from "./types.ts";

/** Decrypts the secrets of an app with the key of this machine. */
export class Secrets {
  private readonly options: SecretsOptions;

  constructor(options: SecretsOptions) {
    this.options = options;
  }

  /**
   * Decrypts what is in the folder of an app into another folder, which only root can open: the values for
   * the Compose file, and each file with its owner.
   */
  async decrypt(
    from: string,
    to: string,
    owners: Plan["secretOwners"],
    given: string[],
  ): Promise<void> {
    await rm(to, { recursive: true, force: true });
    await mkdir(to, { recursive: true, mode: 0o700 });
    const values = existsSync(join(from, secretsFile))
      ? await this.values(join(from, secretsFile), secretsFile)
      : {};
    for (const [name, value] of Object.entries(values)) {
      const isName = /^[A-Za-z_]\w*$/.test(name);
      if (!isName || !isFreeName(name) || given.includes(name)) {
        throw new AppProblem(
          `${secretsFile} can't have a value with the name ${name}. Choose another name.`,
        );
      }
      if (typeof value !== "string" || value.includes("\0")) {
        throw new AppProblem(`The value of ${name} isn't a text.`);
      }
    }
    writeFileSync(join(to, envFile), writeEnv(values as never), {
      mode: 0o600,
    });

    const folder = join(from, secretsFolder);
    if (!existsSync(folder)) return;
    for (const name of await readdir(folder)) {
      const path = `${secretsFolder}/${name}`;
      const source = join(folder, name);
      if (name === envFile || !(await lstat(source)).isFile()) {
        throw new AppProblem(`${path} can't be a secret. Only files can.`);
      }
      const target = join(to, name);
      // Nobody else may see it, not even for the moment until it has its owner.
      writeFileSync(target, "", { mode: 0o600 });
      await this.sops(path, [
        ...["--input-type", "binary", "--output-type", "binary"],
        ...["--output", target, source],
      ]);
      const owner = owners[name];
      if (owner) await chown(target, owner.user, owner.group);
      await chmod(target, 0o400);
    }
  }

  /** The values in an encrypted file. The name is how messages call it. */
  async values(file: string, name: string): Promise<Record<string, unknown>> {
    const types = ["--input-type", "dotenv", "--output-type", "json"];
    return JSON.parse(await this.sops(name, [...types, file]));
  }

  private async sops(name: string, command: string[]): Promise<string> {
    const { run, keyFile } = this.options;
    const { code, out, error } = await run(["sops", "decrypt", ...command], {
      environment: { SOPS_AGE_KEY_FILE: keyFile },
    });
    if (code === 0) return out;
    if (/metadata not found/i.test(error)) {
      throw new AppProblem(
        `${name} isn't encrypted. Encrypt it with SOPS, and replace what was in it, because Git keeps the old file.`,
      );
    }
    if (/failed to get the data key/i.test(error)) {
      throw new AppProblem(
        `This machine can't decrypt ${name}. Encrypt it for the key of this machine.`,
      );
    }
    throw new AppProblem(
      `SOPS can't read ${name}. Maybe the file is damaged, or somebody changed it without SOPS.`,
    );
  }
}

export type SecretsOptions = {
  run: Run;
  /** The age key of this machine. */
  keyFile: string;
};

/** Makes texts safe to show: whatever is in one of these folders with secrets becomes dots. */
export const hideSecrets = (text: string, folders: string[]): string =>
  secretHider(folders)(text);

/** The same for many texts, such as the lines of a log. */
export function secretHider(folders: string[]): (text: string) => string {
  const values = folders.flatMap((folder) => {
    const path = join(folder, envFile);
    if (!existsSync(path)) return [];
    return Object.values(readEnv(readFileSync(path, "utf8")));
  });
  const secrets = values
    // A tool may show only one line of it, or write it as JSON.
    .flatMap((value) => [
      value,
      JSON.stringify(value).slice(1, -1),
      ...value.split("\n"),
    ])
    // Shorter ones are also in ordinary words, and "true" says nothing.
    .filter((value) => value.trim().length >= 5)
    .sort((a, b) => b.length - a.length);
  return (text) =>
    secrets.reduce((hidden, one) => hidden.replaceAll(one, "•••"), text);
}
