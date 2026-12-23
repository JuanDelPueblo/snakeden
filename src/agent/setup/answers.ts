import { machineIdOf } from "../../core/machine-list.ts";
import { nameIn, parseValues } from "../../core/values.ts";
import { AgentProblem } from "../system.ts";
import type { Ask } from "./terminal.ts";

type Rule = {
  /** What it is, for the question and for the list of what is missing. */
  meaning: string;
  /** Nobody sees it while it's typed. */
  secret?: true;
  /** Nothing is an answer too. */
  optional?: true;
  /** The value as setup uses it, or nothing when it's wrong. */
  read: (value: string) => string | undefined;
  /** Follows the name, for example "isn't a domain. Write it like example.com." */
  mistake: string;
};

const token = {
  secret: true,
  read: matching(/^[\x21-\x7e]+$/),
  mistake: "has spaces or strange characters in it. Copy it again.",
} as const;

/** In the order in which they are asked. */
const rules = {
  SNAKEDEN_MACHINE: {
    meaning: "A name for this machine, for example Home server",
    read: (value) =>
      /^[A-Za-z0-9 ._-]{1,60}$/.test(value) && machineIdOf(value) !== ""
        ? value
        : undefined,
    mistake:
      "can have only letters, digits, spaces, dots, dashes and underscores, and at most 60 of them.",
  },
  SNAKEDEN_DOMAIN: {
    meaning:
      "Your domain at Cloudflare. With example.com, SnakeDen opens at den.example.com",
    read: domain,
    mistake: "isn't a domain. Write it like example.com.",
  },
  SNAKEDEN_LISTEN: {
    meaning:
      'Who can open your apps: "everyone" who can reach this machine, or "tailscale" for only the devices in your Tailscale network',
    read: matching(/^(everyone|tailscale)$/),
    mistake: 'must be "everyone" or "tailscale".',
  },
  SNAKEDEN_CLOUDFLARE_TOKEN: {
    meaning:
      "A Cloudflare API token that can edit the DNS records of your domain",
    ...token,
  },
  SNAKEDEN_REPO: {
    meaning:
      "The config repo, a private repository that says what runs on your machines, as owner/name on GitHub",
    read: repository,
    mistake: "isn't a repository. Write it like owner/name.",
  },
  SNAKEDEN_REPO_TOKEN: {
    meaning: "A token that can read and write the config repo",
    ...token,
  },
  SNAKEDEN_PASSWORD: {
    meaning:
      "A password for SnakeDen with at least 12 characters. Leave it empty, and setup makes one",
    secret: true,
    optional: true,
    read: (value) =>
      value.trim().length >= 12 && !/\p{Cc}/u.test(value) ? value : undefined,
    mistake: "must have at least 12 characters.",
  },
} satisfies Record<string, Rule>;

export type AnswerName = keyof typeof rules;
/** What is known, already checked. An empty value is an answer too: "nothing". */
export type Values = Record<AnswerName, string>;

const names = Object.keys(rules) as AnswerName[];
const ruleOf = (name: AnswerName): Rule => rules[name];

export type Sources = {
  environment: Record<string, string | undefined>;
  /** The text of the file that the person gave. */
  file?: string;
  /** Missing when there is no terminal. */
  ask?: Ask;
  hostName: string;
  hasTailscale: boolean;
};

/** Takes each answer from the first source that has it. Reports everything that is wrong or missing at once. */
export async function readAnswers({
  environment,
  // Some editors put an invisible mark at the start.
  file = "",
  ask,
  hostName,
  hasTailscale,
}: Sources): Promise<Values> {
  const text = file.replace(/^\uFEFF/, "");
  const given = parseValues(text);
  const mistakes = [
    // Never shows the line, because it can hold a secret.
    ...unreadLines(text).map(
      (number) =>
        `Line ${number} of the answers file can't be read. Write it like NAME=value, with nothing before the name and no space before the "=".`,
    ),
    ...Object.keys(given)
      .filter((name) => !names.some((known) => known === name))
      .map(
        (name) =>
          `${name} in the answers file isn't an answer that setup knows. Correct or remove it.`,
      ),
  ];

  const defaults: Partial<Values> = {
    SNAKEDEN_MACHINE: hostName,
    SNAKEDEN_LISTEN: hasTailscale ? "tailscale" : "everyone",
    // Setup makes one.
    SNAKEDEN_PASSWORD: "",
  };
  const values: Partial<Values> = {};
  const missing: AnswerName[] = [];
  for (const name of names) {
    const found = [environment[name], given[name]];
    const isNothing = ruleOf(name).optional && found.includes("");
    const value =
      found.find((one) => one?.trim()) ??
      (isNothing ? "" : ask ? undefined : defaults[name]);
    const read = value === undefined ? undefined : readValue(name, value);
    if (read !== undefined) values[name] = read;
    else if (value?.trim()) mistakes.push(`${name} ${ruleOf(name).mistake}`);
    else missing.push(name);
  }

  if (mistakes.length > 0 || (missing.length > 0 && !ask)) {
    throw new AgentProblem(explain(mistakes, ask ? [] : missing));
  }
  for (const name of missing) {
    values[name] = await askFor(name, ask!, defaults[name]);
  }
  return values as Values;
}

/** The numbers of the lines that are neither an answer nor empty nor a comment. */
function unreadLines(text: string): number[] {
  return text
    .split(/\r?\n/)
    .flatMap((line, index) =>
      /^\s*(#|$)/.test(line) || nameIn(line) ? [] : [index + 1],
    );
}

function readValue(name: AnswerName, value: string): string | undefined {
  // A space at the end of a password may be part of it.
  const text = name === "SNAKEDEN_PASSWORD" ? value : value.trim();
  if (text.trim() === "") return ruleOf(name).optional ? "" : undefined;
  return ruleOf(name).read(text);
}

async function askFor(
  name: AnswerName,
  ask: Ask,
  suggestion = "",
): Promise<string> {
  const { meaning, secret, mistake } = ruleOf(name);
  const fallback = readValue(name, suggestion);
  const hint = secret
    ? " (what you type stays invisible)"
    : fallback
      ? ` [${fallback}]`
      : "";
  let problem = "";
  for (;;) {
    const answer = await ask(`${problem}${meaning}${hint}:`, { secret });
    const value = readValue(name, answer.trim() ? answer : (fallback ?? ""));
    if (value !== undefined) return value;
    problem = answer.trim() ? `That ${mistake}\n` : "An answer is needed.\n";
  }
}

function explain(mistakes: string[], missing: AnswerName[]): string {
  const list = (title: string, lines: string[]) =>
    lines.length > 0
      ? [`${title}\n${lines.map((line) => `- ${line}`).join("\n")}`]
      : [];
  return [
    ...list("These answers are wrong:", mistakes),
    ...list(
      "These answers are missing. Put them into a file as NAME=value lines:",
      missing.map((name) => `${name}: ${ruleOf(name).meaning}`),
    ),
  ].join("\n\n");
}

function matching(pattern: RegExp) {
  return (value: string) => (pattern.test(value) ? value : undefined);
}

function domain(value: string): string | undefined {
  const name = value.toLowerCase();
  const fits =
    name.length <= 240 &&
    /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])$/.test(
      name,
    );
  return fits ? name : undefined;
}

function repository(value: string): string | undefined {
  const short = value
    .replace(/^https?:\/\/(www\.)?github\.com\//i, "")
    .replace(/\/+$/, "")
    .replace(/\.git$/, "");
  return /^[A-Za-z0-9][A-Za-z0-9-]*\/(?!\.{1,2}$)[\w.-]+$/.test(short)
    ? short
    : undefined;
}
