import { existsSync, readFileSync, rmSync } from "node:fs";
import { isName } from "../../config/files.ts";
import { machineIdOf } from "../../core/machine-list.ts";
import { nameIn, parseValues } from "../../core/values.ts";
import { ageKeyOf } from "../age-key.ts";
import { writeSafely } from "../store.ts";
import { AgentProblem } from "../system.ts";
import type { Ask } from "./terminal.ts";

type Rule = {
  /** The question, in a few words. It also names the answer in the list of what is missing. */
  question: string;
  /** One line that helps a person who has never heard of it. */
  help: string;
  /** Nobody sees it while it's typed. */
  secret?: true;
  /** Nothing is an answer too. */
  optional?: true;
  /** The value as setup uses it, or nothing when it's wrong. */
  read: (value: string) => string | undefined;
  /** Follows "That", for example "isn't a domain. Write it like example.com." */
  mistake: string;
};

const token = {
  secret: true,
  read: matching(/^[\x21-\x7e]+$/),
  mistake: "has spaces or strange characters in it. Copy it again.",
} as const;
const yesOrNo = {
  read: (value: string) =>
    /^y(es)?$/i.test(value) ? "yes" : /^no?$/i.test(value) ? "no" : undefined,
  mistake: "isn't an answer to this. Type yes or no.",
};

const rules = {
  SNAKEDEN_BEFORE: {
    question: "Did this machine run SnakeDen before?",
    help: "Say yes if you have installed it again and still have its key for secrets.",
    ...yesOrNo,
  },
  SNAKEDEN_REPO: {
    question: "The config repo",
    help: "A private repository on GitHub that says what runs on your machines. Write it as owner/name.",
    read: repository,
    mistake: "isn't a repository. Write it like owner/name.",
  },
  SNAKEDEN_REPO_TOKEN: {
    question: "The token that can write",
    help: "SnakeDen uses it to save settings and accept updates.",
    ...token,
  },
  SNAKEDEN_READ_TOKEN: {
    question: "The token that can only read",
    help: "Every machine gets it, to read what it should run.",
    ...token,
  },
  SNAKEDEN_IMAGES_TOKEN: {
    question: "A token for private images",
    help: "Only needed if an app of yours has a private image on ghcr.io. Press Enter to go on without one.",
    ...token,
    optional: true,
  },
  SNAKEDEN_MACHINE: {
    question: "A name for this machine",
    help: "For example Home server. Its folder in the config repo gets this name too.",
    read: (value) =>
      /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,39}$/.test(value) &&
      isName(machineIdOf(value))
        ? value
        : undefined,
    mistake:
      "can't be a name. Use letters, digits, spaces and dashes, 40 at most.",
  },
  SNAKEDEN_TIME_ZONE: {
    question: "Your time zone",
    help: "For schedules and for the times in logs, for example Europe/Berlin.",
    read: timeZone,
    mistake: "isn't a time zone. Write it like Europe/Berlin or Etc/UTC.",
  },
  SNAKEDEN_DOMAIN: {
    question: "Your domain",
    help: "Your apps get addresses below it. Cloudflare has to manage the domain.",
    read: domain,
    mistake: "isn't a domain. Write it like example.com.",
  },
  SNAKEDEN_ADDRESS: {
    question: "The address of SnakeDen",
    help: "You open SnakeDen in your browser at this address, on any device in your Tailscale network.",
    read: (value) => domain(value.replace(/^https:\/\//i, "")),
    mistake: "isn't an address. Write it like den.example.com.",
  },
  SNAKEDEN_CLOUDFLARE_TOKEN: {
    question: "The Cloudflare token",
    help: "Proves that the domain is yours, so that your apps get certificates.",
    ...token,
  },
  SNAKEDEN_CHANGE_DNS: {
    question: "Change it?",
    help: "Whatever is there now can't be reached at this address anymore.",
    ...yesOrNo,
  },
  SNAKEDEN_PASSWORD: {
    question: "A password for SnakeDen",
    help: "At least 12 characters. Press Enter, and setup makes one and shows it at the end.",
    secret: true,
    optional: true,
    read: (value) =>
      value.trim().length >= 12 && !/\p{Cc}/u.test(value) ? value : undefined,
    mistake: "is too short. Use at least 12 characters.",
  },
  SNAKEDEN_KEY: {
    question: "The key for secrets of this machine",
    help: "You saved it when you set this machine up. The key starts with AGE-SECRET-KEY-1.",
    secret: true,
    read: (value) => ageKeyOf(value)?.privateKey,
    mistake: "isn't a whole key. Copy it again.",
  },
  SNAKEDEN_COMMAND: {
    question: "The command",
    help: "Copy the whole long line that starts with curl.",
    secret: true,
    read: (value) => (invitationIn(value) ? value : undefined),
    mistake: "isn't the whole command. Copy it again.",
  },
  SNAKEDEN_RESTORE: {
    question: "Restore from",
    help: "Type a backup destination or no to skip recovery. If the main den is missing, no stops setup.",
    read: (value) => (/^no?$/i.test(value) ? "no" : value),
    mistake: "isn't the name of a place with backups.",
  },
  SNAKEDEN_START_EMPTY: {
    question: "Start them without data?",
    help: "Say no if you want to copy the data back first. Setup starts the other apps in any case.",
    ...yesOrNo,
  },
} satisfies Record<string, Rule>;

export type AnswerName = keyof typeof rules;
export type Values = Partial<Record<AnswerName, string>>;
const names = Object.keys(rules) as AnswerName[];
const ruleOf = (name: AnswerName): Rule => rules[name];

/** What the command from "Add machine" or "Set up again" says. */
export function invitationIn(
  command: string,
): { address: string; key: string } | undefined {
  const [, address, key] =
    /(https?:\/\/\S+)\s+([\w-]{43}\.[\w-]{43})(\s|$)/.exec(command) ?? [];
  return address && key ? { address, key } : undefined;
}

export type Sources = {
  environment: Record<string, string | undefined>;
  /** The text of the file that the person gave. */
  file?: string;
  /** Where answers are kept until setup is done. Only root can read it. */
  path: string;
  /** Missing when there is no terminal. */
  ask?: Ask;
  say: (line: string) => void;
};

type Question = {
  /** What is right most of the time. Enter takes it, and so does setup without a terminal. */
  suggestion?: string;
  /** Lines to show before the question, such as where to click. */
  before?: string;
  /** Answers with what is wrong with the value, in sentences. `isTyped` is false for one from before. */
  check?: (
    value: string,
    isTyped: boolean,
  ) => Promise<string | undefined> | string | undefined;
};

/** What setup itself has to remember until it's done. */
type Note = "MADE_PASSWORD";

/** Gets each answer from the first source that has it, and keeps it for the next run. */
export class Answers {
  private readonly sources: Sources;
  private readonly given: Values = {};
  private kept: Partial<Record<AnswerName | Note, string>> = {};

  constructor(sources: Sources) {
    this.sources = sources;
    // Some editors put an invisible mark at the start.
    const text = (sources.file ?? "").replace(/^\uFEFF/, "");
    const inFile = parseValues(text);
    const mistakes = [
      // Never shows the line, because it can hold a secret.
      ...unreadLines(text).map(
        (number) =>
          `Line ${number} of the answers file can't be read. Write it like NAME=value, with nothing before the name and no space before the "=".`,
      ),
      ...Object.keys(inFile)
        .filter((name) => !names.some((known) => known === name))
        .map(
          (name) =>
            `${name} in the answers file isn't an answer that setup knows. Correct or remove it.`,
        ),
    ];
    for (const name of names) {
      const value = sources.environment[name] ?? inFile[name];
      if (value === undefined) continue;
      const read = readValue(name, value);
      if (read !== undefined) this.given[name] = read;
      else if (value.trim()) mistakes.push(`${name} ${ruleOf(name).mistake}`);
    }
    if (mistakes.length > 0) {
      throw new AgentProblem(`These answers are wrong:\n${listOf(mistakes)}`);
    }
    if (existsSync(sources.path)) {
      const kept = parseValues(readFileSync(sources.path, "utf8"));
      for (const name of [...names, "MADE_PASSWORD" as const]) {
        if (kept[name] !== undefined) this.kept[name] = kept[name];
      }
    }
  }

  get canAsk(): boolean {
    return this.sources.ask !== undefined;
  }
  /** Whether an earlier run has stopped before it was done. */
  get hasKept(): boolean {
    return Object.keys(this.kept).length > 0;
  }

  /** What is known without asking. */
  find(name: AnswerName): string | undefined {
    return this.given[name] ?? this.kept[name];
  }

  /** Without a terminal, everything that is missing is told at once. */
  requireAll(wanted: AnswerName[]): void {
    if (this.canAsk) return;
    const missing = wanted.filter((name) => this.find(name) === undefined);
    if (missing.length === 0) return;
    const lines = missing.map((name) => {
      const { question, help } = ruleOf(name);
      return `${name}: ${question}. ${help}`;
    });
    throw new AgentProblem(
      `These answers are missing. Put them into a file as NAME=value lines, and add --answers FILE:\n${listOf(lines)}`,
    );
  }

  async need(
    name: AnswerName,
    { suggestion, before, check }: Question = {},
  ): Promise<string> {
    const known = this.find(name) ?? (this.canAsk ? undefined : suggestion);
    if (known !== undefined) {
      const problem = await check?.(known, false);
      if (!problem) return this.keep(name, known);
      if (!this.canAsk) throw new AgentProblem(problem);
      this.sources.say(problem);
    }
    if (!this.canAsk) this.requireAll([name]);
    const { say } = this.sources;
    const { help, question, secret, optional, mistake } = ruleOf(name);
    say(`\n${before ? `${before}\n\n` : ""}${help}`);
    for (;;) {
      const answer = await this.sources.ask!(
        `${question}${suggestion ? ` [${suggestion}]` : ""}${secret ? " (what you type stays invisible)" : ""}:`,
        { secret },
      );
      const value = readValue(
        name,
        answer.trim() ? answer : (suggestion ?? ""),
      );
      if (value === undefined) {
        say(answer.trim() ? `That ${mistake}` : "Type an answer.");
        continue;
      }
      const problem =
        value === "" && optional ? undefined : await check?.(value, true);
      if (!problem) return this.keep(name, value);
      say(problem);
    }
  }

  recall(name: Note): string | undefined {
    return this.kept[name];
  }

  /** Remembers it for the next run. */
  keep(name: AnswerName | Note, value: string): string {
    if (this.kept[name] === value) return value;
    this.kept = { ...this.kept, [name]: value };
    this.write();
    return value;
  }

  drop(name: AnswerName): void {
    delete this.given[name];
    delete this.kept[name];
    this.write();
  }

  /** Setup is done, and the secrets are where they belong. */
  forget(): void {
    this.kept = {};
    rmSync(this.sources.path, { force: true });
  }

  private write(): void {
    const lines = Object.entries(this.kept).map(
      ([name, value]) => `${name}=${value}\n`,
    );
    writeSafely(this.sources.path, lines.join(""));
  }
}

const listOf = (lines: string[]) => lines.map((line) => `- ${line}`).join("\n");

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

function timeZone(value: string): string | undefined {
  if (value === "Etc/UTC" || value === "UTC") return "Etc/UTC";
  try {
    // Only names such as Europe/Berlin, and not +01:00.
    if (!/^[A-Za-z]+\/[A-Za-z0-9_+/-]+$/.test(value)) return undefined;
    new Intl.DateTimeFormat("en", { timeZone: value });
  } catch {
    return undefined;
  }
  // Linux has a file for each, with the right letters.
  const zones = Intl.supportedValuesOf("timeZone");
  const same = zones.find((one) => one.toLowerCase() === value.toLowerCase());
  return same ?? value;
}
