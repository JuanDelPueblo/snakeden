import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { asData, readYaml } from "../../config/data.ts";
import { keyFileIn } from "../age-key.ts";
import { envFile, layoutOf } from "../apps/layout.ts";
import { readEnv } from "../docker/env-file.ts";
import { AgentProblem } from "../system.ts";
import { Answers } from "./answers.ts";
import { updateApp } from "./apps.ts";
import { decryptValues, encryptValues } from "./encrypt.ts";
import { denApp, denOn, keysOf } from "./files.ts";
import {
  hasEnded,
  problemWithReadToken,
  problemWithWriteToken,
  type Repo,
  urlOf,
} from "./github.ts";
import type { SetupOptions } from "./index.ts";
import { readTokenText, writeTokenText } from "./questions.ts";
import { changeRepo } from "./repo.ts";

/**
 * Replaces the tokens of the den that GitHub doesn't accept anymore. The den can't do it itself, because it
 * needs one of them to save the other. Resolves to whether there was one.
 */
export async function renewTokens(options: SetupOptions): Promise<boolean> {
  const { run, root, say, store, access, service, client } = options;
  const { folder, secrets } = layoutOf(root).app(denApp);
  const machine = store.read()!.machineId;
  if (!existsSync(join(secrets, envFile))) return false;
  const now = readEnv(readFileSync(join(secrets, envFile), "utf8"));
  const compose = new Map([
    [
      `${machine}/${denApp}/compose.yaml`,
      readFileSync(join(folder, "compose.yaml"), "utf8"),
    ],
  ]);
  const name = repoOf(compose.values().next().value!);
  const { GITHUB_TOKEN: writer, GITHUB_MACHINES_TOKEN: reader } = now;
  if (!denOn(compose, machine) || !name || !writer) return false;

  const { hosts } = options.forTests ?? {};
  const isWriterOver = await hasEnded({ token: writer, hosts });
  const isReaderOver = !!reader && (await hasEnded({ token: reader, hosts }));
  if (!isWriterOver && !isReaderOver) return false;

  say(
    "GitHub doesn't accept a token of SnakeDen anymore. It has probably ended.",
  );
  const answers = new Answers({
    ...{ environment: options.environment, file: options.file, say },
    ...{ ask: options.ask, path: join(root, "renew.env") },
  });
  const repoWith = (token: string): Repo => ({ name, token, run, hosts });
  const writeToken = isWriterOver
    ? await answers.need("SNAKEDEN_REPO_TOKEN", {
        before: writeTokenText(name),
        check: (token) => problemWithWriteToken(repoWith(token)),
      })
    : writer;
  const next: Record<string, string> = { GITHUB_TOKEN: writeToken };
  if (isReaderOver) {
    const token = await answers.need("SNAKEDEN_READ_TOKEN", {
      before: readTokenText(name),
      check: (token) => problemWithReadToken(repoWith(token)),
    });
    next.GITHUB_MACHINES_TOKEN = token;
    // Without it, this machine couldn't see what comes next.
    access.update({ repo: { url: urlOf(repoWith(token)), token } });
    await service.restart();
  }

  say("Saving it in the config repo");
  const path = `${machine}/${denApp}/secrets.env`;
  const temporary = options.runtimeFolder;
  const privateKey = readFileSync(keyFileIn(root), "utf8");
  await changeRepo(
    repoWith(writeToken),
    async (files) => {
      const before = await decryptValues(
        ...([run, temporary, privateKey, files.get(path)] as const),
      );
      if (!before.GITHUB_TOKEN) {
        throw new AgentProblem(`This machine can't open ${path} in ${name}.`);
      }
      const isDone = Object.entries(next).every(
        ([key, value]) => before[key] === value,
      );
      if (isDone) return {};
      const keys = keysOf(files, machine).join(",");
      const values = { ...before, ...next };
      return { [path]: await encryptValues(run, temporary, keys, values) };
    },
    `Replace a token of ${machine}/${denApp}`,
  );
  say("Giving it to SnakeDen");
  await updateApp(client, denApp, (line) => say(`  ${line}`));
  answers.forget();
  say(
    "SnakeDen has the new token. Delete the old one at GitHub if it's still there.",
  );
  return true;
}

function repoOf(compose: string): string | undefined {
  const yaml = readYaml(compose);
  if ("mistake" in yaml) return undefined;
  for (const service of Object.values(asData(yaml.data.services))) {
    const { GITHUB_REPO } = asData(asData(service).environment);
    if (typeof GITHUB_REPO === "string") return GITHUB_REPO;
  }
  return undefined;
}
