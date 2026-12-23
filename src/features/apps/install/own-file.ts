import { posix } from "node:path";
import {
  isMap,
  isPair,
  isScalar,
  isSeq,
  Scalar,
  visit,
  YAMLMap,
  YAMLSeq,
} from "yaml";
import { isFreeName } from "../../../config/app.ts";
import { variablesIn } from "../../../config/data.ts";
import { readImage, whyNotExact } from "../../../config/image.ts";
import { type DescribeImage, Problem } from "../../../core/drivers.ts";
import { findMistakes, isSecret, replacePasswords } from "../compose-check.ts";
import { itemsOf, pairsOf, partsOf, portOf, textOf } from "./compose-parts.ts";
import { Mounts } from "./own-mounts.ts";
import { isWeak, Keeper, seemsToHavePassword } from "./own-secrets.ts";
import type { AnswerMistake, Change, OwnApp, Question } from "./shared.ts";
import { passwordName, type Template } from "./template.ts";
import { readEnv, substitute, type Variable } from "./variables.ts";
import {
  collectionAt,
  escapeDollars,
  isFilled,
  parse,
  placeholdersIn,
  resolveAliases,
  setEntry,
  setText,
  textNode,
  write,
} from "./yaml-text.ts";

/** A Compose file from elsewhere, once everything in it is as an app here needs it. */
export type OwnFile = {
  template: Template;
  services: OwnApp["services"];
  address?: string;
  changes: Change[];
  /** What SnakeDen can't change by itself. */
  warnings: string[];
};

type Options = {
  /** What stands in the ".env" next to it. */
  env: string;
  /** The names of the pools of the machine. */
  pools: string[];
  describe: DescribeImage;
};

const longest = 200_000;
/** With all variables filled in. A few lines can stand for a lot. */
const longestFilled = 1_000_000;
/** Many files have a list whose entries are all behind "#". Without them, the list goes away here. */
const isEmptyList = /^This list of \w+ is empty\./;
const inData =
  "SnakeDen makes a copy before each update, and backups have it too.";

/**
 * Turns what isn't allowed here into what is, and asks for what the file doesn't say. Nothing in the
 * file chooses where the den writes: a file next to it gets a plain name in one folder.
 */
export async function readOwnFile(
  text: string,
  options: Options,
): Promise<OwnFile | { mistakes: AnswerMistake[] }> {
  const wrong = (sentence: string, line?: number) => ({
    mistakes: [
      { field: "compose", ...(line && { line }), text: sentence },
    ] as AnswerMistake[],
  });
  if (text.trim() === "") return wrong("Paste a Compose file.");
  if (text.length > longest) return wrong("This file is too long.");
  const found = findMistakes([{ file: "", text }], []).filter(
    ({ text: sentence }) => !isEmptyList.test(sentence),
  );
  if (found.length > 0) {
    return {
      mistakes: found
        .toSorted((a, b) => (a.line ?? 0) - (b.line ?? 0))
        .map(({ line, text: sentence }) => ({
          field: "compose",
          ...(line && { line }),
          text: sentence,
        })),
    };
  }
  if (/-----BEGIN [A-Z ]*PRIVATE KEY/.test(text)) {
    return wrong(
      "There is a private key in the file, and everybody who can open the repository could read it there. Take it out.",
    );
  }
  const env = readEnv(options.env);
  if (env.mistake) return { mistakes: [{ field: "env", ...env.mistake }] };
  const reading = new Reading(text, env.values, options);
  await reading.read();
  if (reading.mistakes.length > 0) return { mistakes: reading.mistakes };
  return reading.result();
}

/** Databases and the like. Nobody opens those with a browser. */
const helpers =
  /(^|\/)(postgres|postgis|pgvector|mariadb|mysql|mongo|redis|valkey|memcached|rabbitmq|elasticsearch|opensearch|meilisearch|clickhouse[\w-]*|influxdb|qdrant)\b/;

/** What many projects call the service or the image that has nothing else in its name. */
const plainNames =
  /^(app|application|backend|frontend|main|server|service|web|webapp|webserver|www|latest)$/i;

type Setting = {
  name: string;
  value: string;
  set: (next: string) => void;
};

/** Where a program gets its passwords. Anywhere else in the file, one is a mistake. */
const forPasswords = [
  ...["environment", "labels", "command", "entrypoint", "healthcheck"],
  ...["post_start", "pre_stop"],
];

class Reading {
  readonly mistakes: AnswerMistake[] = [];
  private readonly changes: Change[] = [];
  private readonly questions: Question[] = [];
  private readonly keeper = new Keeper(
    (question) => this.ask(question),
    (name) => this.questions.some(({ id }) => id.toUpperCase() === name),
  );
  private readonly mounts: Mounts;
  private readonly document;
  private readonly root: YAMLMap;
  private readonly services: { name: string; service: YAMLMap }[];
  /** Variables that stand where a password belongs, whatever they are called. */
  private readonly inSecretPlaces = new Set<string>();
  /** What looks like a placeholder and isn't one. */
  private readonly literals: Set<string>;
  private filledLength = 0;
  /** The variables that the file itself names. */
  private readonly used: Set<string>;
  private readonly wasNamed: string | undefined;
  /** What the labels for Traefik say, by service. */
  private readonly routes = new Map<string, { host?: string; port?: number }>();
  private readonly listens = new Map<string, number[]>();
  /** Services whose port the file opens. */
  private readonly published = new Set<string>();

  constructor(
    text: string,
    /** What ".env" says. */
    private readonly env: Map<string, string>,
    private readonly options: Options,
  ) {
    this.document = parse(text);
    resolveAliases(this.document);
    this.root = this.document.contents as unknown as YAMLMap;
    this.used = new Set(variablesIn(text).map(({ name }) => name));
    this.wasNamed = textOf(this.root.get("name", true));
    this.services = pairsOf(this.root.get("services", true)).flatMap(
      ([name, service]) => (isMap(service) ? [{ name, service }] : []),
    );
    this.literals = new Set(placeholdersIn(text + options.env));
    this.mounts = new Mounts({
      pools: options.pools,
      ask: (question) => this.ask(question),
      freeId: (id) => this.freeId(id),
      wrong: (sentence) => this.wrong(sentence),
      change: ({ what, why }) => this.change(what, why),
    });
    for (const { service } of this.services) {
      for (const [key, value] of pairsOf(service)) {
        if (value === null || (isScalar(value) && value.value === null)) {
          service.delete(key);
        }
      }
    }
  }

  async read(): Promise<void> {
    this.readTop();
    for (const { service } of this.services) {
      this.takeEnvFile(service);
      this.takeOpenSettings(service);
    }
    if (this.mistakes.length > 0) return;
    this.fillVariables();
    if (this.mistakes.length > 0) return;
    for (const { name, service } of this.services) {
      this.takeLabels(name, service);
      this.takeClock(service);
    }
    this.hideSecrets();
    const declared = new Map(pairsOf(this.root.get("volumes", true)));
    this.mounts.take(this.services, declared);
    this.root.delete("volumes");
    this.takeNetworks();
    this.takeRestarts();
    this.takePorts();
    if (this.mistakes.length > 0) return;
    await this.takeImages();
    this.explainPasswords();
  }

  /** In an address, many characters would mean something else. */
  private explainPasswords() {
    const text = write(this.document);
    for (const question of this.questions) {
      const variable = `:\${${question.id.toUpperCase()}}@`;
      if (question.kind === "password" && text.includes(variable)) {
        question.hint = `It's part of an address, so use only letters and digits.${question.canBeEmpty ? ` ${emptyHint}` : ""}`;
      }
    }
  }

  result(): OwnFile {
    const services = this.services
      .map(({ name, service }) => {
        const image = textOf(service.get("image", true)) ?? "";
        const port = this.routes.get(name)?.port ?? this.listens.get(name)?.[0];
        const isRouted = this.routes.has(name);
        const rank =
          (isRouted ? 8 : 0) +
          (helpers.test(image) ? 0 : 4) +
          (this.published.has(name) ? 2 : 0) +
          (port ? 1 : 0);
        return { name, rank, ...(port && { port }) };
      })
      .sort((a, b) => b.rank - a.rank)
      .map(({ rank: _, ...one }) => one);
    const [main] = services;
    const address = [...this.routes.values()].find(({ host }) => host)?.host;
    const compose = write(this.document);
    // What only the labels for Traefik have asked for isn't needed anymore.
    const isUsed = (name: string) => compose.includes(`\${${name}}`);
    return {
      template: {
        texts: {},
        id: "own",
        name: readable(this.wasNamed ?? this.nameOf(main?.name)),
        questions: this.questions.filter(({ kind, id }) =>
          kind === "password"
            ? isUsed(passwordName(id))
            : compose.includes(`{{${id}}}`),
        ),
        secrets: [...this.keeper.secrets.values()].filter(({ name }) =>
          isUsed(name),
        ),
        compose,
        settings: "",
        files: this.mounts.files,
      },
      services,
      ...(address && { address }),
      changes: this.changes,
      warnings: this.warnings(),
    };
  }

  private warnings(): string[] {
    const warnings = this.services.flatMap(({ name, service }) =>
      hasTypedPassword(service)
        ? [
            `The command of ${name} may have a password in it, which everybody who can open the repository could read. Write a name such as \${PASSWORD} in its place, and its value into .env.`,
          ]
        : [],
    );
    for (const [name, { value }] of this.contents()) {
      if (!seemsToHavePassword(value as string)) continue;
      warnings.push(
        `The text of ${name} under "configs" may have a password in it, which everybody who can open the repository could read.`,
      );
    }
    const isInComment = write(this.document)
      .split("\n")
      .some((line) => {
        const [, name = "", value = ""] =
          /#\s*(?:-\s*)?["']?([\w.-]+)["']?\s*[=:]\s*["']?([^\s"'$<][^\s"']*)/.exec(
            line,
          ) ?? [];
        return isSecret(name, value);
      });
    if (isInComment) {
      warnings.push(
        "A comment in the file may have a password in it, and comments go into Git as they are. Take it out if it's a real one.",
      );
    }
    const weak = [...this.keeper.secrets.values()].filter(({ value = "" }) =>
      isWeak(value),
    );
    if (weak.length > 0) {
      warnings.push(
        `${valuesOf(weak.map(({ name }) => name))} easy to guess. Choose something longer before you install.`,
      );
    }
    return warnings;
  }

  /** Guesses how people call the app that a service belongs to. */
  private nameOf(service = "app"): string {
    const found = this.services.find(({ name }) => name === service);
    const image = textOf(found?.service.get("image", true)) ?? "";
    const parts = readImage(image).name.split("/").reverse();
    const names = [...parts.slice(0, 2), service];
    // A dot belongs to the address of a registry.
    const isName = (one: string) => one && !/[.:]/.test(one);
    return names.find((one) => isName(one) && !plainNames.test(one)) ?? service;
  }

  private wrong(text: string, field = "compose") {
    if (!this.mistakes.some((one) => one.text === text)) {
      this.mistakes.push({ field, text });
    }
  }

  private change(what: string, why: string) {
    this.changes.push({ what, why });
  }

  private readTop() {
    if (this.root.has("include")) {
      this.wrong(`"include" names another file. Paste everything as one file.`);
    }
    const left = pairsOf(this.root)
      .map(([key]) => key)
      .filter((key) => ["name", "version"].includes(key) || /^x-/.test(key));
    for (const key of left) this.root.delete(key);
    if (left.includes("name")) {
      this.change(
        "The name in the file is left out.",
        "The app has the name that you give it.",
      );
    }
    for (const kind of ["configs", "secrets"]) {
      for (const [name, value] of pairsOf(this.root.get(kind, true))) {
        if (isMap(value) && value.has("file")) {
          this.wrong(
            `"${name}" under "${kind}" is a file that isn't here. Mount it under "volumes" instead, such as ./${name}:/run/secrets/${name}:ro.`,
          );
        }
      }
    }
    for (const { name, service } of this.services) {
      if (service.has("build")) {
        this.wrong(
          `${name} has to be built first. Write the name of a finished image instead of "build".`,
        );
      }
      if (service.has("extends")) {
        this.wrong(
          `${name} takes settings from another place with "extends". Write them into this file.`,
        );
      }
    }
  }

  /** With `env_file`, a service gets everything that is in there. */
  private takeEnvFile(service: YAMLMap) {
    const node = service.get("env_file", true) as unknown;
    if (node === undefined) return;
    const entries = (isSeq(node) ? node.items : [node]).filter(
      (one) =>
        this.env.size > 0 ||
        !isMap(one) ||
        textOf(one.get("required", true)) !== "false",
    );
    const names = entries.flatMap(
      (one) => textOf(isMap(one) ? one.get("path", true) : one) ?? [],
    );
    if (names.length === 0) {
      service.delete("env_file");
      return;
    }
    if (this.env.size === 0) {
      this.wrong(
        `The file takes settings from ${names.join(" and ")}. Paste what is in it too.`,
        "env",
      );
      return;
    }
    service.delete("env_file");
    const known = new Set(this.settingsOf(service).map((one) => one.name));
    const list = collectionAt(service, "environment", () => new YAMLMap());
    for (const [key, value] of this.env) {
      if (known.has(key)) continue;
      // Long lists of what one could set would hide what is set.
      if (value === "" && !this.used.has(key)) continue;
      // As a variable, it takes the same way as one that the file names itself.
      const isName = /^[A-Za-z_]\w*$/.test(key);
      const text = isName ? `\${${key}}` : escapeDollars(value);
      if (isMap(list)) setEntry(list, key, textNode(text));
      else list.add(textNode(`${key}=${text}`));
    }
  }

  /** A setting without a value gets the one from ".env". */
  private takeOpenSettings(service: YAMLMap) {
    const node = service.get("environment", true) as unknown;
    const isGiven = (name: string | undefined): name is string =>
      name !== undefined && this.env.has(name);
    if (isMap(node)) {
      for (const pair of node.items) {
        const name = textOf(pair.key);
        const isOpen = pair.value === null || textOf(pair.value) === undefined;
        if (isOpen && isGiven(name)) pair.value = textNode(`\${${name}}`);
      }
    }
    for (const one of itemsOf(node)) {
      const name = textOf(one);
      if (isGiven(name)) setText(one as Scalar, `${name}=\${${name}}`);
    }
  }

  /** The environment or the labels of a service, which are a list or a map in the file. */
  private settingsOf(service: YAMLMap, key = "environment"): Setting[] {
    const node = service.get(key, true) as unknown;
    const found: Setting[] = [];
    if (isMap(node)) {
      for (const { key, value } of node.items) {
        if (!isScalar(value) || value.value === null) continue;
        found.push({
          name: textOf(key) ?? "",
          value: String(value.value),
          set: (next) => setText(value, next),
        });
      }
    }
    for (const one of itemsOf(node)) {
      const text = textOf(one) ?? "";
      const at = text.indexOf("=");
      if (at < 0) continue;
      const name = text.slice(0, at);
      found.push({
        name,
        value: text.slice(at + 1),
        set: (next) => setText(one as Scalar, `${name}=${next}`),
      });
    }
    return found;
  }

  /**
   * Takes the passwords out of the file: those that are a value of their own, those in an address, and
   * then every other place that has the same ones.
   */
  private hideSecrets() {
    const hidden = new Set<string>();
    const keep = (name: string, value: string) => {
      const inEnv = [...this.env].find(
        ([key, one]) => one === value && isSecret(key, one),
      );
      const kept = this.keeper.keep(inEnv?.[0] ?? name, value);
      if (!inEnv && this.keeper.secrets.has(kept)) hidden.add(kept);
      return kept;
    };
    const settings = this.services.flatMap(({ service }) =>
      ["environment", "labels"].flatMap((key) => this.settingsOf(service, key)),
    );
    for (const { name, value, set } of settings) {
      // Two dollar signs stand for one, and a single one for a variable.
      if (value.replaceAll("$$", "").includes("$")) continue;
      if (!isSecret(name, value) || this.asksIn(value)) continue;
      set(`\${${keep(name, value.replaceAll("$$", "$"))}}`);
    }
    const inTexts = (visitOne: (name: string, node: Scalar) => void) => {
      for (const [name, node] of this.contents()) visitOne(name, node);
      for (const { name: service, service: map } of this.services) {
        // A setting has the better name for a password, so it comes first.
        const parts = pairsOf(map)
          .filter(([key]) => forPasswords.includes(key))
          .sort(([a], [b]) => rankOf(a) - rankOf(b));
        for (const [key, value] of parts) {
          visit(value as Scalar, {
            Scalar(at, node, path) {
              if (at === "key" || typeof node.value !== "string") return;
              const pair = path.at(-1);
              const own = isPair(pair) ? textOf(pair.key) : undefined;
              const [, inList] = /^([\w.-]+)=/.exec(node.value) ?? [];
              const isSetting = key === "environment" || key === "labels";
              visitOne((isSetting && (own ?? inList)) || service, node);
            },
          });
        }
      }
    };
    inTexts((name, node) => {
      const text = replacePasswords(node.value as string, (found) => {
        const plain = found.replaceAll("$$", "");
        if (plain.includes("$") || this.asksIn(plain)) return found;
        // As it is in the address, where some characters are written in another way.
        return `\${${keep(`${name}_PASSWORD`, found.replaceAll("$$", "$"))}}`;
      });
      if (text !== node.value) setText(node, text);
    });
    // Now all of them are known.
    inTexts((_, node) => {
      const text = this.keeper.hideKnown(node.value as string);
      if (text !== node.value) setText(node, text);
    });
    if (hidden.size === 0) return;
    this.change(
      `${valuesOf([...hidden])} encrypted.`,
      "Otherwise everybody who can open the repository could read it there.",
    );
  }

  /** The files that stand in the Compose file itself. */
  private contents(): [name: string, node: Scalar][] {
    return pairsOf(this.root.get("configs", true)).flatMap(([name, value]) => {
      const node = isMap(value) && (value.get("content", true) as unknown);
      return isScalar(node) && typeof node.value === "string"
        ? [[name, node] as [string, Scalar]]
        : [];
    });
  }

  /** Whether a question has to be answered before a text says something. */
  private asksIn(text: string): boolean {
    return placeholdersIn(text).some((id) => !this.literals.has(id));
  }

  /** Remembers which variables have to be passwords, because of where they are. */
  private findSecretPlaces() {
    const take = (text: string) => {
      substitute(
        text,
        ({ name, rest }) => {
          this.inSecretPlaces.add(name);
          take(rest);
          return "";
        },
        "$",
      );
    };
    for (const { service } of this.services) {
      for (const { name, value } of ["environment", "labels"].flatMap((key) =>
        this.settingsOf(service, key),
      )) {
        if (isSecret(name, "secret value")) take(value);
      }
    }
    visit(this.document, {
      Scalar(_, { value }) {
        if (typeof value !== "string" || !value.includes("$")) return;
        replacePasswords(value, (found) => {
          take(found);
          return found;
        });
      },
    });
  }

  private isSecretName(name: string, value = "secret value"): boolean {
    return isSecret(this.inSecretPlaces.has(name) ? "password" : name, value);
  }

  /** Puts in what ".env" says, keeps passwords apart, and asks for the rest. */
  private fillVariables() {
    const filled = new Set<string>();
    const kept = new Set<string>();
    this.findSecretPlaces();
    const visitText = (node: unknown, isFolder = false) => {
      if (!isScalar(node) || typeof node.value !== "string") return;
      if (!node.value.includes("$")) return;
      const { text, unknown } = this.resolve(node.value, filled, kept);
      this.filledLength += text.length;
      if (this.filledLength > longestFilled) {
        this.wrong("With the values from .env, this file gets too long.");
        return visit.BREAK;
      }
      // What stands for a folder of the machine gets a question of its own.
      if (!isFolder) {
        for (const one of unknown) this.askFor(one);
      }
      setText(node, text);
      return undefined;
    };
    for (const { service } of this.services) {
      const volumes = service.get("volumes", true) as unknown;
      for (const entry of itemsOf(volumes)) {
        visitText(isMap(entry) ? entry.get("source", true) : entry, true);
      }
      const image = service.get("image", true) as unknown;
      visitText(image, true);
      const [left] = placeholdersIn(textOf(image) ?? "");
      if (left) {
        this.wrong(
          `The image ${shownText(textOf(image)!)} has no version without ${left}. Write the version into the file.`,
        );
      }
    }
    visit(this.document, {
      Scalar: (key, node) => (key === "key" ? undefined : visitText(node)),
    });
    if (filled.size > 0) {
      this.change(
        `${valuesOf([...filled])} in the Compose file itself.`,
        "There is no .env file here. You can change them in the settings of the app.",
      );
    }
    if (kept.size > 0) {
      this.change(
        `${valuesOf([...kept])} encrypted.`,
        "By its name, that is a password. Only the machine can open it.",
      );
    }
  }

  /** Puts in what is known. What nobody has given a value is in `unknown`, and a placeholder in the text. */
  private resolve(
    text: string,
    filled: Set<string>,
    kept: Set<string>,
  ): { text: string; unknown: Unknown[] } {
    const unknown: Unknown[] = [];
    const replace = ({ name, sign, rest }: Variable): string => {
      if (name === "PWD") return ".";
      if (ownVariables.includes(name)) return `\${${name}}`;
      const given = this.env.get(name);
      const isUnset = given === undefined || (given === "" && sign[0] === ":");
      if (sign.endsWith("+")) return isUnset ? "" : inside(rest);
      if (!isUnset && given !== "") {
        if (this.isSecretName(name, given)) {
          kept.add(name);
          return `\${${this.keeper.keep(name, given)}}`;
        }
        filled.add(name);
        return escapeDollars(given);
      }
      const isNeeded = sign.endsWith("?");
      const isSecretOne = this.isSecretName(name);
      if (sign.endsWith("-") && isUnset) {
        // Everybody can read the password that a file proposes.
        if (rest === "" || !isSecretOne) return inside(rest);
        return this.askForPassword(name, false);
      }
      if (isSecretOne) return this.askForPassword(name, !isNeeded);
      if (given === "") return "";
      const id = this.idFor(name);
      unknown.push({ name, id, isNeeded });
      return `{{${id}}}`;
    };
    const inside = (rest: string) => substitute(rest, replace, "$$") ?? "";
    // The checks have already refused what can't be read.
    return { text: substitute(text, replace, "$$") ?? text, unknown };
  }

  private ask(question: Question) {
    if (this.questions.some(({ id }) => id === question.id)) return;
    this.questions.push(question);
  }

  /** An id that isn't in use, also not as a text in the file that only looks like a placeholder. */
  private freeId(wanted: string): string {
    const isTaken = (id: string) =>
      this.literals.has(id) || this.questions.some((one) => one.id === id);
    const [, start = wanted, number] = /^(.*_)(\d+)$/.exec(wanted) ?? [];
    if (number === undefined) {
      return isTaken(wanted) ? this.freeId(`${wanted}_2`) : wanted;
    }
    let i = Number(number);
    while (isTaken(`${start}${i}`)) i++;
    return `${start}${i}`;
  }

  /** The same for each use of a variable. */
  private readonly ids = new Map<string, string>();
  private idFor(name: string): string {
    const id = this.ids.get(name) ?? this.freeId(name);
    this.ids.set(name, id);
    return id;
  }

  /** Answers with what stands for it in the file. */
  private askForPassword(name: string, canBeEmpty: boolean): string {
    const own = name.toUpperCase();
    // Two names that differ only in capitals would become one.
    const known = this.ids.get(name);
    let id = known ?? name;
    if (!known) {
      const isTaken = (one: string) =>
        this.keeper.names.includes(one.toUpperCase()) ||
        this.questions.some(
          ({ id: other }) => other.toUpperCase() === one.toUpperCase(),
        );
      for (let i = 2; isTaken(id); i++) id = `${name}_${i}`;
      if (!isFreeName(own)) id = `APP_${id}`;
      this.ids.set(name, id);
    }
    const before = this.questions.find((one) => one.id === id);
    if (before) {
      if (!canBeEmpty) delete before.canBeEmpty;
    } else {
      this.ask({
        ...{ id, kind: "password", label: name },
        ...(canBeEmpty && { hint: emptyHint, canBeEmpty: true }),
      });
    }
    if (!canBeEmpty && before) delete before.hint;
    return `\${${id.toUpperCase()}}`;
  }

  private askFor({ name, id, isNeeded }: Unknown) {
    const before = this.questions.find((one) => one.id === id);
    if (before && isNeeded) {
      delete before.canBeEmpty;
      before.hint = "The file needs a value for this.";
    }
    this.ask({
      ...{ id, kind: "text", label: name },
      hint: isNeeded ? "The file needs a value for this." : emptyHint,
      ...(!isNeeded && { canBeEmpty: true }),
    });
  }

  private takeLabels(name: string, service: YAMLMap) {
    const node = service.get("labels", true) as unknown;
    const own: { key: string; value: string }[] = [];
    if (isMap(node)) {
      node.items = node.items.filter(({ key, value }) => {
        const label = { key: textOf(key) ?? "", value: textOf(value) ?? "" };
        if (!label.key.startsWith("traefik.")) return true;
        own.push(label);
        return false;
      });
    }
    if (isSeq(node)) {
      node.items = node.items.filter((one) => {
        const [key = "", ...value] = (textOf(one) ?? "").split("=");
        if (!key.startsWith("traefik.")) return true;
        own.push({ key, value: value.join("=") });
        return false;
      });
    }
    if (own.length === 0) return;
    if (!isFilled(node)) service.delete("labels");
    const valueOf = (pattern: RegExp) =>
      own.find(({ key }) => pattern.test(key))?.value ?? "";
    const host = /Host\(\s*[`"']([a-z0-9.-]+)[`"']/i.exec(
      valueOf(/^traefik\.http\.routers\.[^.]+\.rule$/i),
    )?.[1];
    const port = Number(
      valueOf(/^traefik\.http\.services\.[^.]+\.loadbalancer\.server\.port$/i),
    );
    this.routes.set(name, {
      ...(host && { host: host.toLowerCase() }),
      ...(port > 0 && { port }),
    });
    const others = own.filter(
      ({ key }) =>
        !/^traefik\.(enable|docker\.)|\.(rule|entrypoints|port|service)$|\.tls(\.|$)/i.test(
          key,
        ),
    );
    this.change(
      `The labels for Traefik on ${name} are replaced by an address in traefik.yaml.`,
      others.length > 0
        ? `Traefik reads files here. ${others.map(({ key }) => key).join(", ")} ${others.length === 1 ? "isn't" : "aren't"} in it, so look if you need that.`
        : "Traefik reads files here, and no labels.",
    );
  }

  /** Many files mount the time zone from the machine, which not every system has as a file. */
  private takeClock(service: YAMLMap) {
    const volumes = service.get("volumes", true) as unknown;
    let hasClock = false;
    if (isSeq(volumes)) {
      volumes.items = volumes.items.filter((entry) => {
        const isClock = /^\/etc\/(localtime|timezone)$/.test(
          partsOf(entry)?.source ?? "",
        );
        hasClock ||= isClock;
        return !isClock;
      });
      if (volumes.items.length === 0) service.delete("volumes");
    }
    const zone = this.settingsOf(service).find(({ name }) => name === "TZ");
    if (!hasClock && (!zone || zone.value === "${TZ}")) return;
    if (zone) zone.set("${TZ}");
    else {
      const list = collectionAt(service, "environment", () => new YAMLMap());
      if (isMap(list)) setEntry(list, "TZ", textNode("${TZ}"));
      else list.add(textNode("TZ=${TZ}"));
    }
    const what = "The time zone comes from the machine.";
    if (!this.changes.some((one) => one.what === what)) {
      this.change(what, "Then every app has the same one.");
    }
  }

  private takeNetworks() {
    const networks = this.root.get("networks", true) as unknown;
    if (!isMap(networks)) return;
    const outside = pairsOf(networks)
      .filter(([key, value]) => {
        const external = isMap(value) ? value.get("external", true) : undefined;
        const isExternal =
          isMap(external) || /^(true|yes|on)$/i.test(textOf(external) ?? "");
        return isExternal || key === "proxy" || key === "den";
      })
      .map(([key]) => key);
    if (outside.length === 0) return;
    for (const key of outside) networks.delete(key);
    if (networks.items.length === 0) this.root.delete("networks");
    for (const { service } of this.services) {
      const own = service.get("networks", true) as unknown;
      if (isSeq(own)) {
        own.items = own.items.filter(
          (one) => !outside.includes(textOf(one) ?? ""),
        );
      } else if (isMap(own)) {
        own.items = own.items.filter(
          ({ key }) => !outside.includes(textOf(key) ?? ""),
        );
      }
      if (own !== undefined && !isFilled(own)) service.delete("networks");
    }
    this.change(
      `The app isn't in the network ${outside.join(", ")}.`,
      "This machine doesn't have it. What people open is in the network of Traefik instead.",
    );
  }

  private takeRestarts() {
    const awaited = new Set(
      this.services.flatMap(({ service }) =>
        pairsOf(service.get("depends_on", true)).flatMap(([name, value]) => {
          const condition = isMap(value) ? value.get("condition", true) : "";
          return textOf(condition) === "service_completed_successfully"
            ? [name]
            : [];
        }),
      ),
    );
    const changed = this.services.filter(
      ({ name, service }) =>
        !service.has("restart") &&
        !service.has("profiles") &&
        !awaited.has(name),
    );
    for (const { service } of changed) {
      service.set("restart", textNode("unless-stopped"));
    }
    if (changed.length > 0) {
      this.change(
        `${changed.map(({ name }) => name).join(", ")} ${changed.length === 1 ? "starts" : "start"} again by ${changed.length === 1 ? "itself" : "themselves"}.`,
        "Otherwise the app would stay away after a restart of the machine.",
      );
    }
  }

  private takePorts() {
    for (const { name, service } of this.services) {
      const list = service.get("ports", true) as unknown;
      for (const entry of itemsOf(list)) {
        const { container, protocol, published } = portOf(entry);
        if (container && protocol === "tcp") {
          this.published.add(name);
          this.listens.set(name, [
            ...(this.listens.get(name) ?? []),
            container,
          ]);
        }
        if (container && published === undefined && isScalar(entry)) {
          const end = protocol === "tcp" ? "" : `/${protocol}`;
          entry.value = `${container}:${container}${end}`;
          entry.type = Scalar.QUOTE_DOUBLE;
        }
      }
    }
  }

  private async takeImages() {
    // All at once, but what follows from them in the order of the file.
    const found = await Promise.all(
      this.services.map(async ({ service }) => {
        const image = textOf(service.get("image", true));
        try {
          return image && (await this.options.describe(image));
        } catch (error) {
          if (!(error instanceof Problem)) throw error;
          return error;
        }
      }),
    );
    const fixed: string[] = [];
    const added: string[] = [];
    for (const [i, { name, service }] of this.services.entries()) {
      const facts = found[i];
      const node = service.get("image", true) as unknown;
      if (!facts || !isScalar(node)) continue;
      const isFloating = whyNotExact(String(node.value)) !== undefined;
      if (facts instanceof Problem) {
        // An exact version from a private registry is fine. The machine has its password.
        if (isFloating) this.wrong(facts.message);
        continue;
      }
      if (isFloating) {
        setText(node, facts.image);
        const { name: whole, tag } = readImage(facts.image);
        fixed.push(`${whole.split("/").at(-1)} ${tag}`);
      }
      if (!this.listens.has(name)) {
        const ports = facts.ports.flatMap((port) => {
          const [, number] = /^(\d+)(\/tcp)?$/.exec(port) ?? [];
          return number ? [Number(number)] : [];
        });
        if (ports.length > 0) this.listens.set(name, ports);
      }
      for (const path of this.looseFolders(service, facts.volumes)) {
        const source = this.mounts.ownFolder(`${name}-${posix.basename(path)}`);
        const list = collectionAt(service, "volumes", () => new YAMLSeq());
        if (isSeq(list)) list.add(textNode(`${source}:${path}`));
        added.push(`${path} of ${name}`);
      }
    }
    if (fixed.length > 0) {
      this.change(
        `Each image stays at the version of today: ${fixed.join(", ")}.`,
        "Otherwise nobody could go back to it when a new one doesn't work.",
      );
    }
    if (added.length > 0) {
      this.change(
        `${added.join(" and ")} ${added.length === 1 ? "has a folder" : "have folders"} in the data of the app.`,
        `The file doesn't say where that goes, but the image keeps data there. ${inData}`,
      );
    }
  }

  /** Folders that an image keeps data in, and that the file says nothing about. */
  private looseFolders(service: YAMLMap, volumes: string[]): string[] {
    const clean = (path: string) => path.replace(/(.)\/+$/, "$1");
    const tmpfs = service.get("tmpfs", true) as unknown;
    const targets = [
      ...itemsOf(service.get("volumes", true)).map(
        (one) => partsOf(one)?.target ?? "",
      ),
      ...(isSeq(tmpfs) ? tmpfs.items : [tmpfs]).map(
        (one) => (textOf(one) ?? "").split(":")[0]!,
      ),
    ].map(clean);
    return volumes
      .map(clean)
      .filter((path) => path.startsWith("/") && !targets.includes(path));
  }
}

/** A variable that nobody has given a value. */
type Unknown = { name: string; id: string; isNeeded: boolean };

/** The names that the agent has a value for. */
const ownVariables = ["TZ"];

const rankOf = (key: string) => (key === "environment" ? 0 : 1);

const emptyHint =
  "The file has no value for this. It can stay empty if the app doesn't need it.";

/** As it was in the file. */
const shownText = (text: string) => text.replace(/\{\{(\w+)\}\}/g, "${$1}");

/** Outside of the settings, nobody can tell for sure what is a password. */
function hasTypedPassword(service: YAMLMap): boolean {
  return ["command", "entrypoint"].some((key) => {
    const node = service.get(key, true) as unknown;
    const words = isSeq(node) ? node.items : [node];
    return seemsToHavePassword(words.map((one) => textOf(one) ?? "").join(" "));
  });
}

const mostNamed = 5;
/** Long lists say nothing. */
const listed = (names: string[]) =>
  names.length <= mostNamed + 1
    ? names.join(", ")
    : `${names.slice(0, mostNamed).join(", ")} and ${names.length - mostNamed} more`;
const valuesOf = (names: string[]) =>
  names.length === 1
    ? `The value of ${names[0]} is`
    : `The values of ${listed(names)} are`;

const readable = (text: string) =>
  text.charAt(0).toUpperCase() + text.slice(1).replace(/[-_]+/g, " ");
