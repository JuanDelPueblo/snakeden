import { isIPv4 } from "node:net";
import { isPrivateAddress } from "../../../config/private-address.ts";
import { identify } from "../../../config/identity.ts";
import { readApp } from "../../../config/app.ts";
import { variablesIn } from "../../../config/data.ts";
import { type AnswerMistake, kindOf, type Question } from "./shared.ts";
import { dropVariables, fillIn, placeholdersIn } from "./yaml-text.ts";

/**
 * An app that can be installed: the files of its folder in the config repo, with placeholders for what
 * only a person knows. docs/templates.md describes those of the catalog. A pasted Compose file becomes
 * one too.
 */
export type Template = {
  id: string;
  name: string;
  description?: string;
  group?: string;
  /** A full address of an image. */
  icon?: string;
  website?: string;
  /** What to do first after the install. */
  firstStep?: string;
  /** Until that is done, strangers could get in. */
  isOpenUntilThen?: true;
  /** The service behind the address, and where it listens. Missing when nobody opens the app. */
  opens?: { service: string; port: number };
  questions: Question[];
  /** Passwords that nobody has to type. */
  secrets: Secret[];
  compose: string;
  /** The text of app.toml. */
  settings: string;
  /** What the app reads from files next to its Compose file, by their path. */
  files: Record<string, string>;
  /** Files of the template itself for the same place, with placeholders. */
  texts: Record<string, string>;
  /** Middlewares of Traefik that other apps use, as a file of its own. */
  middlewares?: string;
  /** What wouldn't work behind a login, in a sentence. */
  loginHint?: string;
};

export type Secret = {
  name: string;
  /** Of a value with letters and digits that the den makes up. */
  length: number;
  /** When there is one already. */
  value?: string;
  /** Only a hash of the value is kept. */
  hash?: "argon2id";
};

/** A password is kept in the secrets under this name. */
export const passwordName = (id: string): string => id.toUpperCase();

type Data = Record<string, unknown>;
const isData = (value: unknown): value is Data =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export type TemplateFiles = {
  toml: string;
  compose: string;
  settings?: string;
  traefik?: string;
  /** By their name. */
  texts?: Record<string, string>;
};

/** Throws an error with a sentence for the author of the template. */
export function parseTemplate(id: string, files: TemplateFiles): Template {
  try {
    return readTemplate(id, files);
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    throw new Error(`Template ${id}: ${text}`, { cause: error });
  }
}

function must(condition: unknown, text: string): asserts condition {
  if (!condition) throw new Error(text);
}

function readTemplate(
  id: string,
  { toml, compose, settings = "", traefik, texts = {} }: TemplateFiles,
): Template {
  const file = reader(Bun.TOML.parse(toml), "template.toml");
  const { app } = readApp(`any/${id}`, new Map([["compose.yaml", compose]]));
  const { name, description, group, icon } = identify(app);
  must(
    description && group && icon,
    "compose.yaml needs the labels homepage.name, homepage.description, homepage.group and homepage.icon.",
  );
  const loginHint = file.optionalText("login_hint");
  const template: Template = {
    ...{ id, name, description, group, icon },
    website: file.text("website"),
    opens: { service: file.text("service"), port: file.number("port") },
    firstStep: file.text("first_step"),
    ...(file.flag("open_until_then") && { isOpenUntilThen: true }),
    questions: file.tables("question").map(readQuestion),
    secrets: file.tables("secret").map((entry) => {
      const secret = reader(entry, "[[secret]]");
      const read = {
        name: secret.text("name"),
        length: secret.number("length", 32),
      };
      secret.end();
      return read;
    }),
    ...{ compose, settings, files: {}, texts },
    ...(traefik && { middlewares: traefik }),
    ...(loginHint && { loginHint }),
  };
  file.end();
  checkTemplate(template);
  return template;
}

/** Reads the keys of one table. `end` finds the ones that nothing has asked for. */
function reader(table: unknown, place: string) {
  const data = isData(table) ? table : {};
  const known = new Set<string>();
  const take = (key: string) => {
    known.add(key);
    return data[key];
  };
  const optionalText = (key: string) => {
    const value = take(key);
    if (value === undefined) return undefined;
    must(
      typeof value === "string" && value.trim() !== "",
      `"${key}" in ${place} has to be text.`,
    );
    return value;
  };
  return {
    optionalText,
    text(key: string): string {
      const value = optionalText(key);
      must(value !== undefined, `"${key}" is missing in ${place}.`);
      return value;
    },
    number(key: string, instead?: number): number {
      const value = take(key) ?? instead;
      must(
        typeof value === "number" && Number.isInteger(value) && value > 0,
        `"${key}" in ${place} has to be a whole number.`,
      );
      return value;
    },
    flag(key: string): boolean {
      const value = take(key) ?? false;
      must(
        typeof value === "boolean",
        `"${key}" in ${place} has to be true or false.`,
      );
      return value;
    },
    tables(key: string): unknown[] {
      const value = take(key) ?? [];
      must(
        Array.isArray(value) && value.every(isData),
        `"${key}" in ${place} has to be a list of tables.`,
      );
      return value;
    },
    end() {
      const extra = Object.keys(data).find((key) => !known.has(key));
      must(extra === undefined, `"${extra}" isn't a known key in ${place}.`);
    },
  };
}

const kinds = ["folder", "text", "password", "choice"] as const;

function readQuestion(entry: unknown): Question {
  const id = reader(entry, "[[question]]").text("id");
  const place = `the question "${id}"`;
  const table = reader(entry, place);
  const kind = table.text("kind") as (typeof kinds)[number];
  must(
    kinds.includes(kind),
    `"${kind}" isn't a kind of question. Use ${kinds.join(", ")}.`,
  );
  const options = table.tables("options").map((one) => {
    const option = reader(one, `the options of ${place}`);
    const read = { value: option.text("value"), label: option.text("label") };
    option.end();
    return read;
  });
  const isOptional = table.flag("optional");
  const hint = table.optionalText("hint");
  const proposed = table.optionalText("default");
  const example = table.optionalText("example");
  const format = table.optionalText("format") as Question["format"];
  const hash = table.optionalText("hash") as Question["hash"];
  const question: Question = {
    ...{ id: table.text("id"), kind, label: table.text("label") },
    ...(hint && { hint }),
    ...(proposed && { default: proposed }),
    ...(options.length > 0 && { options }),
    ...(isOptional && { optional: true }),
    ...(example && { example }),
    ...(format && { format }),
    ...(hash && { hash }),
  };
  table.end();
  must(
    !format || (kind === "text" && Object.hasOwn(formats, format)),
    `A text can have the format ${Object.keys(formats).join(", ")}. Change ${place}.`,
  );
  must(
    !hash || (kind === "password" && hash === "argon2id"),
    `A password can have the hash argon2id. Change ${place}.`,
  );
  must(
    (kind === "folder") === (example !== undefined) &&
      /^[a-z-]*$/.test(example ?? ""),
    `A folder needs an "example" such as "photos", and nothing else has one. Change ${place}.`,
  );
  must(
    (kind === "choice") === options.length > 0,
    kind === "choice"
      ? `A choice needs options, and ${place} has none.`
      : `Only a choice has options, and ${place} isn't one.`,
  );
  must(
    kind !== "password" || (!isOptional && proposed === undefined),
    `A password is always needed and can't have a default. Change ${place}.`,
  );
  if (proposed !== undefined && proposed !== "{{lan}}") {
    const problem = problemWith(question, proposed, []);
    must(!problem, `The default of ${place} isn't allowed. ${problem}`);
  }
  return question;
}

/** The den fills these in itself. "domain" is what comes after the first name of the address. */
const ownPlaceholders = ["url", "host", "domain"];
/** The agent does that with these. */
const givenVariables = [
  "APP_DATA",
  "APP_CACHE",
  "TZ",
  "MACHINE",
  "RENDER_GROUP",
];

/** What the checks of the config repo can't see in a template. */
function checkTemplate({
  compose,
  questions,
  secrets,
  opens,
  id,
  website = "",
  description = "",
  texts,
}: Template) {
  must(!description.endsWith("."), `The description can't end with a period.`);
  must(
    website.startsWith("https://") && URL.canParse(website),
    `"website" has to be an address that starts with https://.`,
  );
  must(
    opens?.service === id,
    `The service that people open needs the name of the folder, "${id}". Other apps reach it by that name.`,
  );
  const passwords = questions.filter(({ kind }) => kind === "password");
  const names = [
    ...questions.map((one) => one.id),
    ...secrets.map(({ name }) => name),
    ...passwords.map((one) => passwordName(one.id)),
  ];
  const twice = names.find((name, i) => names.indexOf(name) !== i);
  must(twice === undefined, `"${twice}" is there twice.`);
  for (const one of questions) {
    must(
      /^[a-z][a-z0-9_]*$/.test(one.id) && !ownPlaceholders.includes(one.id),
      `The question "${one.id}" needs another id, of small letters, digits and "_".`,
    );
  }
  for (const { name, length } of secrets) {
    must(
      /^[A-Z][A-Z0-9_]*$/.test(name) && length >= 16 && length <= 128,
      `The secret "${name}" needs a name in capitals, and a length from 16 to 128.`,
    );
  }

  const used = new Set(placeholdersIn(compose));
  for (const one of questions) {
    must(
      used.has(one.id) === (one.kind !== "password"),
      one.kind === "password"
        ? `{{${one.id}}} is a password. Write \${${passwordName(one.id)}} instead, so that it stays out of the file.`
        : `The question "${one.id}" isn't used in compose.yaml.`,
    );
  }
  for (const [path, text] of Object.entries(texts)) {
    // These are written without a look at YAML, which an answer of a person could break.
    const other = placeholdersIn(text).find(
      (name) => !ownPlaceholders.includes(name),
    );
    must(
      other === undefined,
      `{{${other}}} can't be in ${path}. Only ${ownPlaceholders.map((one) => `{{${one}}}`).join(", ")} can.`,
    );
  }
  for (const name of used) {
    must(
      ownPlaceholders.includes(name) ||
        questions.some((one) => one.id === name),
      `There's no question for {{${name}}}.`,
    );
  }
  const declared = [
    ...secrets.map(({ name }) => name),
    ...passwords.map((one) => passwordName(one.id)),
  ];
  const variables = variablesIn(compose).map(({ name }) => name);
  for (const name of variables) {
    must(
      [...declared, ...givenVariables].includes(name),
      `\${${name}} is neither a secret nor a password of the template.`,
    );
  }
  for (const name of declared) {
    must(variables.includes(name), `\${${name}} isn't used in compose.yaml.`);
  }
}

/** Whether something that looks like a file is a folder, as the person says. */
export const isFolderInstead = (
  { id, orFolder }: Question,
  answers: Record<string, string>,
) => orFolder !== undefined && answers[kindOf(id)] === "folder";

const maxLength: Record<Question["kind"], number> = {
  ...{ folder: 300, text: 1000, password: 1000, choice: 200, file: 100_000 },
};

/** What is wrong with the answers. */
export function checkAnswers(
  { questions }: Pick<Template, "questions">,
  answers: Record<string, string>,
  /** Of the machine. */
  pools: string[],
): AnswerMistake[] {
  return questions.flatMap((question) => {
    const { id } = question;
    const answer = Object.hasOwn(answers, id) ? answers[id]! : "";
    if (isFolderInstead(question, answers)) return [];
    const text = problemWith(question, answer, pools);
    return text ? [{ field: id, text }] : [];
  });
}

const formats: Record<
  NonNullable<Question["format"]>,
  { is: (text: string) => boolean; hint: string }
> = {
  name: {
    is: (text) => /^[a-z0-9][a-z0-9._-]*$/i.test(text),
    hint: "Use only letters, digits, dots, dashes and underscores.",
  },
  email: {
    is: (text) => /^[\w.+-]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(text),
    hint: "Write an email address, such as you@example.com.",
  },
  // On an address on the internet, anybody could use what answers there.
  lan: {
    is: (text) => isIPv4(text) && isPrivateAddress(text),
    hint: "Write an address of your network at home. It begins with 192.168., 10., or 172.16. to 172.31.",
  },
};

function problemWith(
  { kind, options, optional, canBeEmpty, example, format }: Question,
  answer: string,
  pools: string[],
): string | undefined {
  if (answer.trim() === "") {
    // Without one, the folder is in the data of the app.
    const isFine = optional || canBeEmpty || kind === "folder";
    if (isFine && answer === "") return undefined;
    return kind === "choice" ? "Choose one." : "This can't be empty.";
  }
  if (answer.length > maxLength[kind]) {
    return `Use at most ${maxLength[kind]} characters.`;
  }
  if (kind === "file") {
    return /-----BEGIN [A-Z ]*PRIVATE KEY/.test(answer)
      ? "This has a private key in it, and everybody who can open the repository could read it there. Take it out."
      : undefined;
  }
  if (/[\p{Cc}\p{Zl}\p{Zp}]/u.test(answer)) {
    return "Leave out line breaks and tabs.";
  }
  if (kind === "folder") return problemWithFolder(answer, pools, example);
  if (kind === "choice" && !options?.some(({ value }) => value === answer)) {
    return "Choose one of the options.";
  }
  return format && !formats[format].is(answer)
    ? formats[format].hint
    : undefined;
}

function problemWithFolder(
  path: string,
  pools: string[],
  name = "files",
): string | undefined {
  const example = `/mnt/${pools[0] ?? "tank"}/${name}`;
  const [, start, pool, ...steps] = path.split("/");
  if (path[0] !== "/" || start !== "mnt" || !pool) {
    return `Write a folder on a pool of the machine, such as ${example}.`;
  }
  if (pools.length > 0 && !pools.includes(pool)) {
    return pools.length === 1
      ? `This machine has no pool ${pool}. Its folders begin with /mnt/${pools[0]}.`
      : `This machine has no pool ${pool}. It has ${pools.join(", ")}.`;
  }
  if (steps.length === 0) return `Choose a folder in it, such as ${example}.`;
  if (steps.some((step) => ["", ".", ".."].includes(step))) {
    return `Write the folder without a slash at the end, and without dots, such as ${example}.`;
  }
  // Compose would take these for something else.
  return /[:$]|\s$/.test(path)
    ? "Choose a folder without a colon or a dollar sign in its name."
    : undefined;
}

export type Address = { url: string; host: string; domain: string };

export function addressOf(host: string): Address {
  const domain = host.slice(host.indexOf(".") + 1);
  return { url: host && `https://${host}`, host, domain };
}

/** The files of the template itself, with the address of the app in them. */
export const fillTexts = (
  { texts }: Pick<Template, "texts">,
  address: Address,
): [path: string, text: string][] =>
  Object.entries(texts).map(([path, text]) => [
    path,
    text.replace(
      /\{\{(\w+)\}\}/g,
      (_, name: string) => address[name as keyof Address],
    ),
  ]);

/** The Compose file with the answers in it. */
export function fillTemplate(
  {
    compose,
    questions,
    files,
  }: Pick<Template, "compose" | "questions" | "files">,
  answers: Record<string, string>,
  /** Only for the catalog. In a file from elsewhere, {{url}} is a text like any other. */
  address?: Address,
): string {
  const plain: Record<string, string> = { ...address };
  const raw: Record<string, string> = {};
  const unset: string[] = [];
  for (const question of questions) {
    const { id, kind, optional, canBeEmpty, orFolder } = question;
    const answer = answers[id] ?? "";
    if (kind === "file") {
      const path = Object.keys(files).find((one) => files[one] === id)!;
      const isFolder = isFolderInstead(question, answers);
      raw[id] = isFolder ? `\${APP_DATA}/${orFolder}` : `./${path}`;
      raw[`${id}_end`] = isFolder ? "" : ":ro";
      continue;
    }
    if (canBeEmpty && answer === "") {
      if (kind === "password") unset.push(passwordName(id));
      else raw[id] = "";
      continue;
    }
    const isOwnFolder = kind === "folder" && answer === "" && !optional;
    if (isOwnFolder) raw[id] = `\${APP_DATA}/${id.replaceAll("_", "-")}`;
    else if (kind === "text" || kind === "folder" || kind === "choice") {
      plain[id] = answer;
    }
  }
  return dropVariables(fillIn(compose, plain, raw), unset);
}
