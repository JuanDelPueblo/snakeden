import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { asData, readYaml } from "../../config/data.ts";
import { keyFileIn } from "../age-key.ts";
import { envFile, layoutOf } from "../apps/layout.ts";
import { readEnv } from "../docker/env-file.ts";
import type { State } from "../store.ts";
import { Answers } from "./answers.ts";
import { updateApp } from "./apps.ts";
import { denApp } from "./files.ts";
import {
  addressOf,
  hasEnded,
  problemWithReadToken,
  problemWithWriteToken,
  type Repo,
} from "./github.ts";
import type { SetupOptions } from "./index.ts";
import { readTokenText, writeTokenText } from "./questions.ts";
import { RepoSecrets, requireReadable, saveSecretsStep } from "./secrets.ts";
import { apply } from "./steps.ts";

/**
 * Replaces the tokens of the den that GitHub doesn't accept anymore. The den can't do it itself, because it
 * needs one of them to save the other. Resolves to whether there was one.
 */
export async function renewTokens(
  options: SetupOptions,
  { machineId: machine }: State,
): Promise<boolean> {
  const { run, root, say, access, service, client, temporary } = options;
  const { folder, secrets } = layoutOf(root).app(denApp);
  if (!existsSync(join(secrets, envFile))) return false;
  const now = readEnv(readFileSync(join(secrets, envFile), "utf8"));
  const name = repoOf(readFileSync(join(folder, "compose.yaml"), "utf8"));
  const { GITHUB_TOKEN: writer, GITHUB_MACHINES_TOKEN: reader } = now;
  if (!name || !writer) return false;

  const { hosts } = options.forTests ?? {};
  const isWriterOver = await hasEnded({ token: writer, hosts });
  const isReaderOver = !!reader && (await hasEnded({ token: reader, hosts }));
  if (!isWriterOver && !isReaderOver) return false;

  say(
    "GitHub doesn't accept a token of SnakeDen anymore. The token has probably ended.",
  );
  const answers = new Answers({
    ...{ environment: options.environment, file: options.file, say },
    ...{ ask: options.ask, path: join(root, "renew.env") },
  });
  const repoWith = (token: string): Repo => ({ name, token, run, hosts });
  const next: Record<string, string> = {};
  if (isWriterOver) {
    next.GITHUB_TOKEN = await answers.need("SNAKEDEN_REPO_TOKEN", {
      before: writeTokenText(name),
      check: (token) => problemWithWriteToken(repoWith(token)),
    });
  }
  if (isReaderOver) {
    const token = await answers.need("SNAKEDEN_READ_TOKEN", {
      before: readTokenText(name),
      check: (token) => problemWithReadToken(repoWith(token)),
    });
    next.GITHUB_MACHINES_TOKEN = token;
    // Without it, this machine couldn't see what comes next.
    const repo = { url: addressOf(name), token };
    access.update({ repo }, { byHand: true });
  }
  if (!(await service.isRunning())) await service.install();

  const privateKey = readFileSync(keyFileIn(root), "utf8");
  const repoSecrets = new RepoSecrets({ run, temporary, machine, privateKey });
  const writeRepo = repoWith(next.GITHUB_TOKEN ?? writer);
  await requireReadable(writeRepo, repoSecrets, denApp);
  const wanted = { [denApp]: next };
  await apply([saveSecretsStep(writeRepo, repoSecrets, wanted)], say);
  say("Give it to SnakeDen");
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
