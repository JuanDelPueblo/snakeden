import { hostname } from "node:os";
import { join } from "node:path";
import { Problem } from "../core/drivers.ts";
import { hideInLog, hideSecrets, logError } from "../core/log.ts";
import {
  answersFile,
  askInstallApps,
  askTakeOver,
  readAnswers,
  readAnswersFile,
  saveAnswers,
  toAnswers,
} from "./answers.ts";
import { checkMachine, tailscaleAddress } from "./checks.ts";
import { withLock } from "./compose.ts";
import { findExisting, needsCloudflareToken } from "./existing.ts";
import { host } from "./host.ts";
import { installsKomodo, newSteps } from "./install.ts";
import { secretFiles } from "./layout.ts";
import { hideSaved, protectStep } from "./secrets.ts";
import { apply, type Planned, plan } from "./steps.ts";
import { askInTerminal, hasTerminal } from "./terminal.ts";
import type { Answers, Finding, Part, Setup, Step } from "./types.ts";
import { type UpdateResult, updatePart } from "./update.ts";

const usage = `Use it like this:
  sudo sh setup.sh [--plan] [--yes] [--answers FILE]
  sudo sh setup.sh update traefik|komodo
  sudo sh setup.sh --only-docker

  --plan          Show what would change, and stop
  --yes           Agree to all changes, including installing Docker
  --answers FILE  Take the answers from a file with NAME=value lines
  --only-docker   Check the machine, install Docker if it's missing, and stop`;

type Command =
  | { kind: "install"; planOnly: boolean; yes: boolean; file?: string }
  | { kind: "update"; part: Part };

const say = (text: string) => console.log(printable(text));

/**
 * Names and errors come from Git, Komodo and containers. Nothing in them may move the cursor or
 * clear the terminal of root.
 */
export function printable(text: string): string {
  return hideSecrets(
    Bun.stripANSI(text).replace(/\p{Cc}/gu, (character) =>
      character === "\n" || character === "\t" ? character : "",
    ),
  );
}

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
      printable(
        `\n${text.trim()}\n${await howToChange(text)}\nThen run the same command again.`,
      ),
    );
    return 1;
  }
}

/** Setup doesn't ask for an answer that it has saved, so a message that names one has to say what to do. */
export async function howToChange(
  text: string,
  folder = process.env.SNAKEDEN_FOLDER || "/etc/snakeden",
): Promise<string> {
  // The start script sets the others.
  const [name] =
    /\bSNAKEDEN_(?!(FOLDER|VERSION|IMAGE|TIMEZONE)\b)[A-Z_]+\b/.exec(text) ??
    [];
  const isSaved = await Bun.file(join(folder, answersFile)).exists();
  if (!name || !isSaved || text.includes("--answers")) return "";
  return `\nTo change an answer that setup has saved, write ${name}=VALUE into a file and add --answers FILE.\n`;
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
  await hideSaved(folder);
  const ask = hasTerminal() ? askInTerminal : undefined;
  let looking: ReturnType<typeof findExisting> | undefined;
  const findParts = () => (looking ??= findExisting(host, folder));
  let values = await readAnswers({
    environment: process.env,
    file: file === undefined ? undefined : await readAnswersFile(file),
    folder,
    ask,
    hostName: hostname(),
    hasTailscale: tailscaleAddress() !== undefined,
    needsCloudflareToken: async () =>
      needsCloudflareToken(folder, (await findParts()).traefik),
  });
  const existing = await findParts();
  values = await askTakeOver(values, existing, ask);
  const isForeign =
    existing.komodo !== undefined &&
    !(await installsKomodo(folder, toAnswers(values).machine, existing.komodo));
  values = await askInstallApps(values, isForeign, ask);

  const answers = toAnswers(values);
  const setup: Setup = { folder, version, timezone, host, say, answers };

  say("\nChecking this machine");
  const findings = await checkMachine(setup, existing);
  if (findings.length > 0) say(findingsText(findings));
  if (findings.some(({ level }) => level === "problem")) {
    const texts = findings.map(({ text }) => text).join("\n");
    say(
      `${await howToChange(texts)}\nNothing was changed. Run setup again when this is solved.`,
    );
    return 1;
  }

  const steps: Step[] = [
    protectStep(folder),
    saveAnswers(folder, values),
    ...newSteps(setup, existing),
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
  // Two at once would make different passwords for the same database.
  await withLock(folder, () => apply(steps, say), "setup.lock");
  say(`\n${addressText(answers)}`);
  say(
    `To see the password, run: sudo grep DEN_PASSWORD ${folder}/${secretFiles.den}`,
  );
  return 0;
}

async function update(part: Part): Promise<number> {
  const { folder } = readPlace(process.env);
  await hideSaved(folder);
  hideInLog([process.env.SNAKEDEN_REPO_TOKEN ?? ""]);
  const result = await updatePart(part, { folder, host, say });
  say(`\n${updateText(part, result)}`);
  return result.outcome === "undone" ? 1 : 0;
}

export function updateText(part: Part, result: UpdateResult): string {
  const name = part === "traefik" ? "Traefik" : "Komodo";
  switch (result.outcome) {
    case "nothing":
      return `Nothing to do. ${name} runs the version in the config repo.`;
    case "updated":
      return `${name} is updated from ${result.from} to ${result.to}.`;
    case "undone":
      return `${name} ${result.to} didn't work, so ${result.from} runs again with its old data. ${result.reason}\nPut ${result.from} back into the config repo, or solve this and update again.`;
  }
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
      "SNAKEDEN_VERSION is missing or wrong. Start setup with setup.sh.",
    );
  }
  return {
    folder,
    version,
    timezone: /^[A-Za-z][\w/+-]*$/.test(timezone) ? timezone : "UTC",
  };
}

export function planText(planned: Planned[]): string {
  const said = new Set<string>();
  const groups = planned.map(({ step, sentences }) => {
    // Two steps can need the same thing first, and only one of them does it.
    const news = sentences.filter((sentence) => !said.has(sentence));
    for (const sentence of news) said.add(sentence);
    return `${step.title}\n${news.map((sentence) => `  - ${sentence}`).join("\n")}`;
  });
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
    ...list("warning", "Warnings:"),
    ...list("problem", "Setup can't start yet:"),
  ].join("\n");
}

const addressText = ({ domain }: Answers) =>
  `SnakeDen is ready: https://den.${domain}`;

// Last, so that everything above is there.
if (import.meta.main) process.exit(await main(Bun.argv.slice(2)));
