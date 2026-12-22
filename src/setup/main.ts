import { hostname } from "node:os";
import { Problem } from "../core/drivers.ts";
import { hideInLog, hideSecrets, logError } from "../core/log.ts";
import {
  askTakeOver,
  readAnswers,
  readAnswersFile,
  saveAnswers,
  toAnswers,
} from "./answers.ts";
import { checkMachine, tailscaleAddress } from "./checks.ts";
import { findExisting } from "./existing.ts";
import { host } from "./host.ts";
import { joinSteps, newSteps } from "./install.ts";
import { secretFiles } from "./layout.ts";
import { readSecrets } from "./secrets.ts";
import { apply, type Planned, plan } from "./steps.ts";
import { askInTerminal, hasTerminal } from "./terminal.ts";
import type { Answers, Finding, Part, Setup, Step } from "./types.ts";
import { updatePart } from "./update.ts";

const usage = `Use it like this:
  setup [--plan] [--yes] [--answers FILE]
  setup update traefik|komodo

  --plan          Show what would change, and stop
  --yes           Don't ask before the changes
  --answers FILE  Take the answers from a file with NAME=value lines`;

type Command =
  | { kind: "install"; planOnly: boolean; yes: boolean; file?: string }
  | { kind: "update"; part: Part };

const say = (text: string) => console.log(hideSecrets(text));

if (import.meta.main) process.exit(await main(Bun.argv.slice(2)));

async function main(words: string[]): Promise<number> {
  try {
    const command = readCommand(words);
    return command.kind === "update"
      ? await update(command.part)
      : await install(command);
  } catch (error) {
    if (process.env.SNAKEDEN_DEBUG) logError("Setup failed", error);
    const text = error instanceof Error ? error.message : String(error);
    console.error(
      hideSecrets(`\n${text.trim()}\n\nRun setup again to continue.`),
    );
    return 1;
  }
}

export function readCommand(words: string[]): Command {
  if (words[0] === "update") {
    const part = words[1];
    if (words.length === 2 && (part === "traefik" || part === "komodo")) {
      return { kind: "update", part };
    }
    throw new Problem(usage);
  }
  const command: Command = { kind: "install", planOnly: false, yes: false };
  const rest = [...words];
  while (rest.length > 0) {
    const word = rest.shift()!;
    if (word === "--plan") command.planOnly = true;
    else if (word === "--yes") command.yes = true;
    else if (word === "--answers" && rest[0]) command.file = rest.shift();
    else throw new Problem(`Setup doesn't know "${word}". ${usage}`);
  }
  return command;
}

async function install({
  planOnly,
  yes,
  file,
}: Extract<Command, { kind: "install" }>): Promise<number> {
  const { folder, version, timezone } = readPlace(process.env);
  const ask = hasTerminal() ? askInTerminal : undefined;
  let values = await readAnswers({
    environment: process.env,
    file: file === undefined ? undefined : await readAnswersFile(file),
    folder,
    ask,
    hostName: hostname(),
    hasTailscale: tailscaleAddress() !== undefined,
  });
  const existing =
    values.SNAKEDEN_MODE === "join" ? {} : await findExisting(host, folder);
  values = await askTakeOver(values, existing, ask);

  const answers = toAnswers(values);
  const shared = { folder, version, timezone, host, say };
  const setup: Setup<Answers> = { ...shared, answers };

  say("\nChecking this machine");
  const findings = await checkMachine(setup);
  if (findings.length > 0) say(findingsText(findings));
  if (findings.some(({ level }) => level === "problem")) {
    say("\nNothing was changed. Run setup again when this is solved.");
    return 1;
  }

  const steps: Step[] = [
    saveAnswers(folder, values),
    ...(answers.mode === "join"
      ? joinSteps({ ...shared, answers })
      : newSteps({ ...shared, answers }, existing)),
  ];
  const planned = await plan(steps);
  if (planned.length === 0) {
    say(`\nNothing to do. ${addressText(answers)}`);
    return 0;
  }
  say(planText(planned));
  if (planOnly) return 0;
  if (!yes) {
    if (!ask) {
      throw new Problem(
        "There is no terminal to answer in, so nothing was changed. If you agree with this plan, add --yes.",
      );
    }
    const answer = await ask("\nDo this? [y/N]");
    if (!/^y(es)?$/i.test(answer.trim())) {
      say("Nothing was changed.");
      return 1;
    }
  }
  say("");
  await apply(steps, say);
  say(`\n${addressText(answers)}`);
  if (answers.mode === "new") {
    say(`To see the password, run: sudo cat ${folder}/${secretFiles.den}`);
  }
  return 0;
}

async function update(part: Part): Promise<number> {
  const { folder } = readPlace(process.env);
  // Only so that they never appear in a message.
  for (const file of Object.values(secretFiles)) {
    await readSecrets(folder, file);
  }
  hideInLog([process.env.SNAKEDEN_REPO_TOKEN ?? ""]);
  await updatePart(part, { folder, host, say });
  return 0;
}

/** What the start script says. All of it ends up in Compose files. */
export function readPlace(environment: Record<string, string | undefined>) {
  const folder = environment.SNAKEDEN_FOLDER || "/etc/snakeden";
  const version = environment.SNAKEDEN_VERSION ?? "";
  const timezone = environment.SNAKEDEN_TIMEZONE ?? "";
  if (!/^(\/[\w-][\w.-]*)+$/.test(folder)) {
    throw new Problem(
      "SNAKEDEN_FOLDER isn't a full path. Write it like /etc/snakeden, without spaces.",
    );
  }
  if (!/^\w[\w.-]{0,127}$/.test(version)) {
    throw new Problem(
      "SNAKEDEN_VERSION is missing or wrong. Start setup with setup.sh, which sets it.",
    );
  }
  return {
    folder,
    version,
    timezone: /^[A-Za-z][\w/+-]*$/.test(timezone) ? timezone : "UTC",
  };
}

export function planText(planned: Planned[]): string {
  const groups = planned.map(
    ({ step, sentences }) =>
      `${step.title}\n${sentences.map((sentence) => `  - ${sentence}`).join("\n")}`,
  );
  return `\nSetup will do this:\n\n${groups.join("\n\n")}`;
}

function findingsText(findings: Finding[]): string {
  const list = (level: Finding["level"], title: string) => {
    const texts = findings.filter((finding) => finding.level === level);
    return texts.length === 0
      ? []
      : [`\n${title}\n${texts.map(({ text }) => `  - ${text}`).join("\n")}`];
  };
  return [
    ...list("warning", "Good to know:"),
    ...list("problem", "Setup can't start yet:"),
  ].join("\n");
}

function addressText(answers: Answers): string {
  return answers.mode === "new"
    ? `SnakeDen is ready: https://den.${answers.domain}`
    : `${answers.machine} is in the Komodo at ${answers.komodoUrl}`;
}
