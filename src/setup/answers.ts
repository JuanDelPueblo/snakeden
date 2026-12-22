import { readFile } from "node:fs/promises";
import { Problem } from "../core/drivers.ts";
import { hideInLog } from "../core/log.ts";
import { nameIn } from "../core/values.ts";
import { secretFiles } from "./layout.ts";
import { parseValues, readSecrets, writeSecrets } from "./secrets.ts";
import type { Ask } from "./terminal.ts";
import {
  type Answers,
  type Existing,
  machineFolder,
  type Step,
} from "./types.ts";

export const answersFile = "answers.env";

type Rule = {
  /** What it is, for the question and for the list of what is missing. */
  meaning: string;
  /** Only for one mode. */
  mode?: Answers["mode"];
  /** Never asked and never missing. */
  optional?: true;
  /** Where the value is kept, by the name that its reader uses. */
  secret?: { file: string; name: string };
  /** The value as setup uses it, or nothing when it's wrong. */
  read: (value: string) => string | undefined;
  /** Follows the name, for example "isn't a domain. Write it like example.com." */
  mistake: string;
};

const token = {
  read: matching(/^[\x21-\x7e]+$/),
  mistake: "has spaces or strange characters in it. Copy it again.",
};
const address = {
  read: (value: string) => webAddress(value),
  mistake:
    "isn't a web address without a password in it. Write it like https://example.com.",
};

/** In the order in which they are asked. */
const rules = {
  SNAKEDEN_MODE: {
    meaning:
      '"new" to install everything here, or "join" to add this machine to the Komodo on another one',
    read: matching(/^(new|join)$/),
    mistake: 'must be "new" or "join".',
  },
  SNAKEDEN_MACHINE: {
    meaning: "A name for this machine, for example Cloud server",
    read: (value) =>
      /^[A-Za-z0-9 ._-]{1,63}$/.test(value) && machineFolder(value) !== ""
        ? value
        : undefined,
    mistake:
      "can have only letters, digits, spaces, dots, dashes and underscores, and at most 63 of them.",
  },
  SNAKEDEN_DOMAIN: {
    mode: "new",
    meaning:
      "Your domain at Cloudflare. With example.com, SnakeDen opens at den.example.com",
    read: domain,
    mistake: "isn't a domain. Write it like example.com.",
  },
  SNAKEDEN_LISTEN: {
    mode: "new",
    meaning:
      'Who can open your apps: "everyone" who can reach this machine, or "tailscale" for only the devices in your Tailscale network',
    read: matching(/^(everyone|tailscale)$/),
    mistake: 'must be "everyone" or "tailscale".',
  },
  SNAKEDEN_CLOUDFLARE_TOKEN: {
    mode: "new",
    meaning:
      "A Cloudflare API token that can edit the DNS records of your domain",
    secret: { file: secretFiles.traefik, name: "CF_DNS_API_TOKEN" },
    ...token,
  },
  SNAKEDEN_REPO: {
    meaning:
      "The config repo, a private repository that says what runs on your machines, as owner/name on GitHub or as a full address",
    read: repository,
    mistake:
      "isn't a repository. Write it like owner/name, or like https://git.example.com/owner/name without a password in it.",
  },
  SNAKEDEN_REPO_TOKEN: {
    meaning: "A token that can read and write the config repo",
    secret: { file: secretFiles.repo, name: "REPO_TOKEN" },
    ...token,
  },
  SNAKEDEN_PASSWORD: {
    mode: "new",
    meaning:
      "A password for SnakeDen with at least 12 characters. Leave it empty, and setup makes one",
    secret: { file: secretFiles.den, name: "DEN_PASSWORD" },
    read: (value) =>
      value.trim().length >= 12 && !/\p{Cc}/u.test(value) ? value : undefined,
    mistake: "must have at least 12 characters.",
  },
  SNAKEDEN_KOMODO_URL: {
    mode: "join",
    meaning:
      "The address of your Komodo, for example https://komodo.example.com",
    read: (value) => webAddress(value, "https?|wss?"),
    mistake: address.mistake,
  },
  SNAKEDEN_ONBOARDING_KEY: {
    mode: "join",
    meaning:
      "An onboarding key, which you create in Komodo under Settings, Onboarding",
    secret: { file: secretFiles.periphery, name: "PERIPHERY_ONBOARDING_KEY" },
    ...token,
  },
  SNAKEDEN_TAKE_OVER: {
    mode: "new",
    optional: true,
    meaning:
      "Whether setup moves the Compose files of Traefik and Komodo into the config repo",
    read: (value) =>
      ({ yes: "yes", y: "yes", no: "no", n: "no" })[value.toLowerCase()],
    mistake: 'must be "yes" or "no".',
  },
  SNAKEDEN_KOMODO_ADMIN: {
    mode: "new",
    optional: true,
    meaning: "An administrator of the Komodo on this machine",
    // It must not look like an option of Komodo's command line.
    read: matching(/^[\w@.][\w@.+-]{0,99}$/),
    mistake: "isn't a user name in Komodo.",
  },
  SNAKEDEN_KOMODO_SERVER: {
    mode: "new",
    optional: true,
    meaning: "The name that the Komodo on this machine has for it",
    read: matching(/^[^\p{Cc}"'`$\\]{1,100}$/u),
    mistake: "isn't the name of a server in Komodo.",
  },
  SNAKEDEN_ACME_SERVER: {
    mode: "new",
    optional: true,
    meaning: "Another certificate authority",
    ...address,
  },
  SNAKEDEN_ACME_CA: {
    mode: "new",
    optional: true,
    meaning: "The certificate of that authority",
    read: matching(/^(\/[\w-][\w.-]*)+$/),
    mistake: "isn't the full path of a file on this machine.",
  },
  SNAKEDEN_CLOUDFLARE_API: {
    mode: "new",
    optional: true,
    meaning: "Another address for Cloudflare's API",
    ...address,
  },
  SNAKEDEN_DNS_RESOLVERS: {
    mode: "new",
    optional: true,
    meaning: "The name servers that Traefik asks",
    read: matching(/^[A-Za-z0-9.-]+:\d{1,5}(,[A-Za-z0-9.-]+:\d{1,5})*$/),
    mistake: "isn't a list of name servers. Write it like 192.0.2.1:53.",
  },
  SNAKEDEN_KOMODO_VERSION: {
    mode: "new",
    optional: true,
    meaning: "The version of Komodo for a new installation",
    read: matching(/^\d+\.\d+\.\d+(-[A-Za-z0-9.-]+)?$/),
    mistake: "isn't a version. Write it like 2.4.0.",
  },
} satisfies Record<string, Rule>;

export type AnswerName = keyof typeof rules;
/** What is known, already checked. An empty value is an answer too: "nothing". */
export type Values = Partial<Record<AnswerName, string>>;

const names = Object.keys(rules) as AnswerName[];
/** The start script reads these before setup runs. */
const forStartScript = ["SNAKEDEN_INSTALL_DOCKER"];
const ruleOf = (name: AnswerName): Rule => rules[name];

export type Sources = {
  environment: Record<string, string | undefined>;
  /** The text of the file that the person gave. */
  file?: string;
  folder: string;
  /** Missing when there is no terminal. */
  ask?: Ask;
  hostName: string;
  hasTailscale: boolean;
  /** Asked only when setup installs everything here. */
  needsCloudflareToken: () => Promise<boolean>;
};

/** Takes each answer from the first source that has it. Reports everything that is wrong or missing at once. */
export async function readAnswers({
  environment,
  file,
  folder,
  ask,
  hostName,
  hasTailscale,
  needsCloudflareToken,
}: Sources): Promise<Values> {
  const given = parseValues(file ?? "");
  const known: string[] = [...names, ...forStartScript];
  const mistakes = [
    // Never shows the line, because it can hold a secret.
    ...unreadLines(file ?? "").map(
      (number) =>
        `Line ${number} of the answers file can't be read. Write it like NAME=value, with nothing before the name and no space before the "=".`,
    ),
    ...Object.keys(given)
      .filter((name) => !known.includes(name))
      .map(
        (name) =>
          `${name} in the answers file isn't an answer that setup knows. Correct or remove it.`,
      ),
  ];
  const sources = [environment, given, await readSaved(folder)];

  const values: Values = {};
  const missing: AnswerName[] = [];
  const defaults: Values = {
    SNAKEDEN_MODE: "new",
    SNAKEDEN_MACHINE: hostName,
    SNAKEDEN_LISTEN: hasTailscale ? "tailscale" : "everyone",
    // Setup makes one.
    SNAKEDEN_PASSWORD: "",
  };
  for (const name of names) {
    const { secret, optional } = ruleOf(name);
    if (secret) {
      hideInLog(sources.map((source) => source[name] ?? ""));
    }
    if (!applies(name, values)) continue;
    if (name === "SNAKEDEN_CLOUDFLARE_TOKEN" && !(await needsCloudflareToken()))
      continue;
    const found = sources.map((source) => source[name]);
    const full = found.find((value) => value?.trim());
    // Nothing is an answer for some, so that a person can take one back.
    const value =
      optional && found.find((entry) => entry !== undefined) === ""
        ? ""
        : (full ?? (canBeEmpty(name) && found.includes("") ? "" : undefined));
    if (value === undefined) {
      if (!optional) missing.push(name);
    } else {
      const read = readValue(name, value);
      if (read === undefined) mistakes.push(`${name} ${ruleOf(name).mistake}`);
      else values[name] = read;
    }
    // Everything after it depends on the mode.
    if (name === "SNAKEDEN_MODE" && missing.includes(name) && ask) {
      values[name] = await askFor(name, ask, defaults[name]);
      missing.length = 0;
    }
  }

  if (!ask) {
    for (const name of [...missing]) {
      if (name === "SNAKEDEN_MODE") continue;
      const value = readValue(name, defaults[name] ?? "");
      if (value === undefined) continue;
      values[name] = value;
      missing.splice(missing.indexOf(name), 1);
    }
  }
  if (mistakes.length > 0 || (missing.length > 0 && !ask)) {
    throw new Problem(explain(mistakes, ask ? [] : missing));
  }
  for (const name of missing) {
    values[name] = await askFor(name, ask!, defaults[name]);
  }
  return values;
}

/** The numbers of the lines that are neither an answer nor empty nor a comment. */
function unreadLines(text: string): number[] {
  return text
    .split(/\r?\n/)
    .flatMap((line, index) =>
      /^\s*(#|$)/.test(line) || nameIn(line) ? [] : [index + 1],
    );
}

/** Only when something is there that setup didn't install, and nobody has decided yet. */
export async function askTakeOver(
  values: Values,
  existing: { traefik?: Existing; komodo?: Existing },
  ask?: Ask,
): Promise<Values> {
  const found = [
    existing.traefik && !existing.traefik.ours && "Traefik",
    existing.komodo && !existing.komodo.ours && "Komodo",
  ].filter(Boolean);
  if (found.length === 0 || values.SNAKEDEN_TAKE_OVER || !ask) return values;
  const [them, are, their] =
    found.length > 1 ? ["them", "are", "their"] : ["it", "is", "its"];
  const question = `${found.join(" and ")} ${are} already on this machine, and setup uses ${them} without a change. Answer yes to also move ${their} Compose ${found.length > 1 ? "files" : "file"} into the config repo, so that setup can update ${them}`;
  return {
    ...values,
    SNAKEDEN_TAKE_OVER: await askFor("SNAKEDEN_TAKE_OVER", ask, "no", question),
  };
}

export function toAnswers(values: Values): Answers {
  const need = (name: AnswerName) => {
    const value = values[name];
    if (value) return value;
    throw new Problem(explain([], [name]));
  };
  const maybe = (name: AnswerName) => values[name] || undefined;
  const shared = {
    machine: need("SNAKEDEN_MACHINE"),
    repo: need("SNAKEDEN_REPO"),
    repoToken: need("SNAKEDEN_REPO_TOKEN"),
  };
  if (values.SNAKEDEN_MODE === "join") {
    return {
      ...shared,
      mode: "join",
      komodoUrl: need("SNAKEDEN_KOMODO_URL"),
      onboardingKey: need("SNAKEDEN_ONBOARDING_KEY"),
    };
  }
  return {
    ...shared,
    mode: "new",
    domain: need("SNAKEDEN_DOMAIN"),
    cloudflareToken: maybe("SNAKEDEN_CLOUDFLARE_TOKEN"),
    listen: need("SNAKEDEN_LISTEN") === "tailscale" ? "tailscale" : "everyone",
    takeOver: values.SNAKEDEN_TAKE_OVER === "yes",
    password: maybe("SNAKEDEN_PASSWORD"),
    komodoAdmin: maybe("SNAKEDEN_KOMODO_ADMIN"),
    komodoServer: maybe("SNAKEDEN_KOMODO_SERVER"),
    certificates: {
      acmeServer: maybe("SNAKEDEN_ACME_SERVER"),
      acmeCa: maybe("SNAKEDEN_ACME_CA"),
      cloudflareApi: maybe("SNAKEDEN_CLOUDFLARE_API"),
      resolvers: maybe("SNAKEDEN_DNS_RESOLVERS"),
    },
    versions: { komodo: maybe("SNAKEDEN_KOMODO_VERSION") },
  };
}

/** The first step, so that the next run asks nothing. */
export function saveAnswers(folder: string, values: Values): Step {
  const wanted: Record<string, Record<string, string>> = {};
  for (const name of names) {
    const value = values[name];
    const { secret } = ruleOf(name);
    if (value === undefined) continue;
    // That nobody chose a password isn't a secret, and the next run needs to know it.
    const [file, key] =
      secret && value ? [secret.file, secret.name] : [answersFile, name];
    (wanted[file] ??= {})[key] = value;
  }
  async function changed() {
    const files: string[] = [];
    for (const [file, entries] of Object.entries(wanted)) {
      const saved = await readSecrets(folder, file);
      if (Object.entries(entries).some(([key, value]) => saved[key] !== value))
        files.push(file);
    }
    return files;
  }
  return {
    id: "answers",
    title: "Save your answers",
    needed: async () => {
      const files = await changed();
      return [
        ...(files.includes(answersFile)
          ? [
              `Write them to ${folder}/${answersFile}, so that the next run doesn't ask again`,
            ]
          : []),
        ...(files.some((file) => file !== answersFile)
          ? [
              `Write the passwords and tokens to ${folder}/secrets, which only root can open`,
            ]
          : []),
      ];
    },
    apply: async () => {
      for (const file of await changed()) {
        await writeSecrets(folder, file, wanted[file]!);
      }
    },
  };
}

export async function readAnswersFile(path: string): Promise<string> {
  try {
    // Some editors put an invisible mark at the start.
    return (await readFile(path, "utf8")).replace(/^\uFEFF/, "");
  } catch {
    throw new Problem(
      `The answers file ${path} can't be read. Check the path after --answers.`,
    );
  }
}

async function readSaved(folder: string): Promise<Values> {
  const saved: Values = await readSecrets(folder, answersFile);
  for (const name of names) {
    const { secret } = ruleOf(name);
    if (!secret) continue;
    const value = (await readSecrets(folder, secret.file))[secret.name];
    if (value) saved[name] = value;
  }
  return saved;
}

/** While the mode is missing, "new" is as good as any for telling what else is. */
function applies(name: AnswerName, values: Values): boolean {
  const { mode } = ruleOf(name);
  return mode === undefined || mode === (values.SNAKEDEN_MODE ?? "new");
}

function canBeEmpty(name: AnswerName): boolean {
  return name === "SNAKEDEN_PASSWORD" || ruleOf(name).optional === true;
}

function readValue(name: AnswerName, value: string): string | undefined {
  // A space at the end of a password may be part of it.
  const text = name === "SNAKEDEN_PASSWORD" ? value : value.trim();
  if (text.trim() === "") return canBeEmpty(name) ? "" : undefined;
  return ruleOf(name).read(text);
}

async function askFor(
  name: AnswerName,
  ask: Ask,
  suggestion?: string,
  question = ruleOf(name).meaning,
): Promise<string> {
  const { secret, mistake } = ruleOf(name);
  const fallback = suggestion && readValue(name, suggestion);
  const hint = fallback ? ` [${fallback}]` : "";
  let problem = "";
  for (;;) {
    const answer = await ask(`${problem}${question}${hint}:`, {
      secret: secret !== undefined,
    });
    const value = readValue(name, answer.trim() ? answer : (fallback ?? ""));
    // Not a wrong one. Hiding "a" would garble every text after it.
    if (secret && value) hideInLog([value]);
    if (value !== undefined && (value || !ruleOf(name).optional)) return value;
    problem = answer.trim() ? `That ${mistake}\n` : "An answer is needed.\n";
  }
}

function explain(mistakes: string[], missing: AnswerName[]): string {
  const parts = [];
  if (mistakes.length > 0) {
    parts.push(
      `These answers are wrong:\n${mistakes.map((mistake) => `- ${mistake}`).join("\n")}`,
    );
  }
  if (missing.length > 0) {
    parts.push(
      `These answers are missing:\n${missing.map((name) => `- ${name}: ${ruleOf(name).meaning}`).join("\n")}\nPut them into a file as NAME=value lines, and add --answers FILE.`,
    );
  }
  return parts.join("\n\n");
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

/** Without anything that YAML, Compose or a URL could read as something else. */
function webAddress(value: string, schemes = "https?"): string | undefined {
  const pattern = new RegExp(
    `^(${schemes})://([A-Za-z0-9.-]+|\\[[0-9A-Fa-f:.]+\\])(:\\d{1,5})?(/[\\w.~%/-]*)?$`,
  );
  if (!pattern.test(value) || !URL.canParse(value)) return undefined;
  return value.replace(/\/+$/, "");
}

function repository(value: string): string | undefined {
  const short = value
    .replace(/^https?:\/\/(www\.)?github\.com\//i, "")
    .replace(/\/+$/, "")
    .replace(/\.git$/, "");
  if (/^[A-Za-z0-9][A-Za-z0-9-]*\/(?!\.{1,2}$)[\w.-]+$/.test(short)) {
    return short;
  }
  const full = webAddress(value);
  return full && new URL(full).pathname.length > 1 ? full : undefined;
}
