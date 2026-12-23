import { existsSync, readFileSync } from "node:fs";
import type { Files } from "../../config/files.ts";
import { ageKeyOf } from "../age-key.ts";
import { envFile, layoutOf } from "../apps/layout.ts";
import { readEnv } from "../docker/env-file.ts";
import type { Run } from "../run.ts";
import { AgentProblem } from "../system.ts";
import { decryptValues, encryptValues } from "./encrypt.ts";
import { keysOf } from "./files.ts";
import type { Repo } from "./github.ts";
import { changeRepo, type NewFiles, readRepo } from "./repo.ts";
import type { Step } from "./steps.ts";

/** In the place of an app, for the secrets next to machine.toml. No app can have this name. */
export const machineItself = "/";

/** Values by their name, for each app. */
export type AppSecrets = Record<string, Record<string, string>>;

/** Reads and changes the secrets of one machine in the config repo. */
export class RepoSecrets {
  constructor(
    private readonly options: {
      run: Run;
      temporary: string;
      machine: string;
      privateKey: string;
    },
  ) {}

  /** Empty when the app has none, or when this machine can't open them. */
  async read(files: Files, app: string): Promise<Record<string, string>> {
    const { run, temporary, privateKey } = this.options;
    const text = files.get(this.pathOf(app));
    return await decryptValues(run, temporary, privateKey, text);
  }

  /** The names of the values that the repo has otherwise, for each app that has secrets there. */
  async differences(files: Files, wanted: AppSecrets): Promise<string[]> {
    const found: string[] = [];
    for (const [app, values] of Object.entries(wanted)) {
      const before = await this.read(files, app);
      if (Object.keys(before).length === 0) continue;
      for (const [name, value] of Object.entries(values)) {
        if (before[name] === value) continue;
        found.push(app === machineItself ? name : `${name} of ${app}`);
      }
    }
    return found;
  }

  /** The files with these values in the place of others. All other values stay. */
  async changed(files: Files, wanted: AppSecrets): Promise<NewFiles> {
    const { run, temporary, machine } = this.options;
    const next: NewFiles = {};
    for (const [app, values] of Object.entries(wanted)) {
      if ((await this.differences(files, { [app]: values })).length === 0) {
        continue;
      }
      const known = keysOf(files, machine);
      const own = ageKeyOf(this.options.privateKey)!.publicKey;
      const keys = (known.length > 0 ? known : [own]).join(",");
      const all = { ...(await this.read(files, app)), ...values };
      next[this.pathOf(app)] = await encryptValues(run, temporary, keys, all);
    }
    return next;
  }

  private pathOf(app: string): string {
    const { machine } = this.options;
    return app === machineItself
      ? `${machine}/secrets.env`
      : `${machine}/${app}/secrets.env`;
  }
}

/** Saves values that are other than those in the repo. */
export function saveSecretsStep(
  repo: Repo,
  secrets: RepoSecrets,
  wanted: AppSecrets,
): Step {
  return {
    title: `Save the new tokens in ${repo.name}`,
    needed: async () =>
      (await secrets.differences(await readRepo(repo), wanted)).map(
        (name) => `Change ${name} in ${repo.name}`,
      ),
    async apply() {
      await changeRepo(
        repo,
        (files) => secrets.changed(files, wanted),
        "Replace tokens",
      );
    },
  };
}

/** Throws when this machine can't open the secrets of an app. */
export async function requireReadable(
  repo: Repo,
  secrets: RepoSecrets,
  app: string,
): Promise<void> {
  const values = await secrets.read(await readRepo(repo), app);
  if (Object.keys(values).length > 0) return;
  throw new AgentProblem(
    `This machine can't open the secrets of ${app} in ${repo.name}.`,
  );
}

/** Whether the installed app has these values. True for one that isn't there. */
export function hasSecrets(
  root: string,
  app: string,
  wanted: Record<string, string> = {},
): boolean {
  const { secrets } = layoutOf(root).app(app);
  const path = `${secrets}/${envFile}`;
  if (!existsSync(path)) return true;
  const now = readEnv(readFileSync(path, "utf8"));
  return Object.entries(wanted).every(([name, value]) => now[name] === value);
}
