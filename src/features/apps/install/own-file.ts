import { posix } from "node:path";
import { isMap, isScalar, isSeq, Scalar, visit, YAMLMap, YAMLSeq } from "yaml";
import { isFreeName } from "../../../config/app.ts";
import { variablesIn } from "../../../config/data.ts";
import { readImage, whyNotExact } from "../../../config/image.ts";
import { type DescribeImage, Problem } from "../../../core/drivers.ts";
import { findMistakes, isSecret, passwordIn } from "../compose-check.ts";
import {
  isDevice,
  isFile,
  isSystem,
  itemsOf,
  pairsOf,
  type Parts,
  partsOf,
  plainName,
  portOf,
  readEnv,
  textOf,
} from "./compose-parts.ts";
import type { AnswerMistake, Change, OwnApp, Question } from "./shared.ts";
import type { Secret, Template } from "./template.ts";
import {
  collectionAt,
  escapeDollars,
  isFilled,
  parse,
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
  const reading = new Reading(text, options);
  await reading.read();
  if (reading.mistakes.length > 0) return { mistakes: reading.mistakes };
  return reading.result();
}

/** What the file asks for with a variable that nobody has given a value. */
type Unknown = { name: string };
type Resolved = { text: string; unknown?: Unknown };

/** Databases and the like. Nobody opens those with a browser. */
const helpers =
  /(^|\/)(postgres|postgis|pgvector|mariadb|mysql|mongo|redis|valkey|memcached|rabbitmq|elasticsearch|opensearch|meilisearch|clickhouse[\w-]*|influxdb|qdrant)\b/;

/** What many projects call the service or the image that has nothing else in its name. */
const plainNames =
  /^(app|application|backend|frontend|main|server|service|web|webapp|webserver|www|latest)$/i;

/** Stands for a password that somebody has to choose, and everybody knows it. */
const isPlaceholder = (value: string) =>
  /^(change|replace|your|enter|insert|please)[-_ ]?(me|this|it|with|a|your|random|secure|super|long|secret|password)?\b.*$|^<.*>$|^(x{3,}|\*{3,}|todo|secret|password|example)$/i.test(
    value,
  );

class Reading {
  readonly mistakes: AnswerMistake[] = [];
  private readonly changes: Change[] = [];
  private readonly questions: Question[] = [];
  private readonly secrets = new Map<string, Secret>();
  private readonly folders = new Map<string, string>();
  private readonly files = new Map<string, string>();
  private readonly document;
  private readonly root: YAMLMap;
  private readonly services: { name: string; service: YAMLMap }[];
  private readonly env: Map<string, string>;
  /** The variables that the file itself names. */
  private readonly used: Set<string>;
  private readonly wasNamed: string | undefined;
  /** What the labels for Traefik say, by service. */
  private readonly routes = new Map<string, { host?: string; port?: number }>();
  private readonly listens = new Map<string, number[]>();
  private owner: string | undefined;
  /** The names of passwords that are asked for, by what stands for them in the file. */
  private readonly chosen = new Map<string, string>();
  /** Services whose port the file opens. */
  private readonly published = new Set<string>();

  constructor(
    text: string,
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
    this.env = readEnv(options.env);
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
    this.hideTypedSecrets();
    this.fillVariables();
    for (const { name, service } of this.services) {
      this.takeLabels(name, service);
      this.takeClock(service);
    }
    this.takeVolumes();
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
        question.hint =
          "It's part of an address, so use only letters and digits.";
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
    return {
      template: {
        id: "own",
        name: readable(this.wasNamed ?? this.nameOf(main?.name)),
        questions: this.questions,
        secrets: [...this.secrets.values()],
        compose: write(this.document),
        settings: this.owner ? `owner = "${this.owner}"\n` : "",
        files: Object.fromEntries(this.files),
      },
      services,
      ...(address && { address }),
      changes: this.changes,
      warnings: this.services.flatMap(({ name, service }) =>
        hasTypedPassword(service)
          ? [
              `The command of ${name} may have a password in it, which everybody who can open the repository could read. Write a name such as \${PASSWORD} in its place, and its value into .env.`,
            ]
          : [],
      ),
    };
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
    const entries = isSeq(node) ? node.items : [node];
    const names = entries.flatMap(
      (one) => textOf(isMap(one) ? one.get("path", true) : one) ?? [],
    );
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
      const text = `\${${key}}`;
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

  /** The environment of a service, which is a list or a map in the file. */
  private settingsOf(service: YAMLMap) {
    const node = service.get("environment", true) as unknown;
    const found: {
      name: string;
      value: string;
      set: (next: string) => void;
    }[] = [];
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

  /** Keeps a password, and says by which name the file reaches it. The same value needs only one. */
  private keep(name: string, value: string): string {
    const same = [...this.secrets.values()].find((one) => one.value === value);
    const asked = this.chosen.get(value);
    if (same || asked) return same?.name ?? asked!;
    const plain = name.toUpperCase().replace(/\W/g, "_");
    const start =
      /^[A-Z_]/.test(plain) && isFreeName(plain) ? plain : `APP_${plain}`;
    let free = start;
    const taken = () => [...this.secrets.keys(), ...this.chosen.values()];
    for (let i = 2; taken().includes(free); i++) free = `${start}_${i}`;
    if (isPlaceholder(value)) {
      this.chosen.set(value, free);
      this.askForPassword(free);
    } else this.secrets.set(free, { name: free, length: 32, value });
    return free;
  }

  /** Passwords that stand in the file itself. */
  private hideTypedSecrets() {
    const hidden = new Set<string>();
    const settings = this.services.flatMap(({ service }) =>
      this.settingsOf(service),
    );
    for (const { name, value, set } of settings) {
      // Two dollar signs stand for one, and a single one for a variable.
      if (value.replaceAll("$$", "").includes("$")) continue;
      if (!isSecret(name, value)) continue;
      set(`\${${this.keep(name, value.replaceAll("$$", "$"))}}`);
      if (!isPlaceholder(value)) hidden.add(name);
    }
    for (const { name, value, set } of settings) {
      const password = passwordIn(value);
      if (!password || password.includes("$")) continue;
      // As it is in the address, where some characters are written in another way.
      const kept = this.keep(`${name}_PASSWORD`, password);
      set(value.replace(`:${password}@`, `:\${${kept}}@`));
      hidden.add(name);
    }
    if (hidden.size === 0) return;
    this.change(
      `${valuesOf([...hidden])} encrypted.`,
      "Otherwise everybody who can open the repository could read it there.",
    );
  }

  /** Puts in what ".env" says, keeps passwords apart, and asks for the rest. */
  private fillVariables() {
    const filled = new Set<string>();
    const kept = new Set<string>();
    const visitText = (node: unknown, isFolder = false) => {
      if (!isScalar(node) || typeof node.value !== "string") return;
      if (!node.value.includes("$")) return;
      const { text, unknown } = this.resolve(node.value, filled, kept);
      if (unknown && isFolder) {
        // What it stands for is a folder of the machine, which has a question of its own.
        setText(node, text);
        return;
      }
      if (unknown) this.askFor(unknown.name);
      setText(node, text);
    };
    for (const { service } of this.services) {
      const volumes = service.get("volumes", true) as unknown;
      for (const entry of itemsOf(volumes)) {
        visitText(isMap(entry) ? entry.get("source", true) : entry, true);
      }
      const image = service.get("image", true) as unknown;
      visitText(image, true);
      const left = /\{\{(\w+)\}\}/.exec(textOf(image) ?? "")?.[1];
      if (left) {
        this.wrong(
          `The image ${textOf(image)!.replace(/\{\{(\w+)\}\}/g, "${$1}")} has no version without ${left}. Write the version into the file.`,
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

  private resolve(
    text: string,
    filled: Set<string>,
    kept: Set<string>,
  ): Resolved {
    let unknown: Unknown | undefined;
    const result = text.replace(
      variable,
      (whole, plain, braced, sign, rest) => {
        if (whole === "$$") return whole;
        const name = (plain ?? braced) as string;
        if (name === "PWD") return ".";
        const given = this.env.get(name);
        const isKept =
          !given &&
          (this.secrets.has(name) || [...this.chosen.values()].includes(name));
        if (isKept || ownVariables.includes(name)) return `\${${name}}`;
        const isUnset =
          given === undefined ||
          (given === "" &&
            (sign?.[0] === ":" || isSecret(name, "secret value")));
        if (sign?.endsWith("+")) return isUnset ? "" : (rest as string);
        if (!isUnset) {
          if (isSecret(name, given)) {
            if (!isPlaceholder(given)) kept.add(name);
            return `\${${this.keep(name, given)}}`;
          }
          filled.add(name);
          return escapeDollars(given);
        }
        if (sign?.endsWith("-") && !isSecret(name, "secret value")) {
          const inner = this.resolve(rest as string, filled, kept);
          unknown ??= inner.unknown;
          return inner.text;
        }
        if (isSecret(name, "secret value")) {
          this.askForPassword(name);
          return `\${${name.toUpperCase()}}`;
        }
        unknown = { name };
        return `{{${name}}}`;
      },
    );
    return { text: result, ...(unknown && { unknown }) };
  }

  private ask(question: Question) {
    if (this.questions.some(({ id }) => id === question.id)) return;
    this.questions.push(question);
  }

  private askForPassword(name: string) {
    this.ask({ id: name, kind: "password", label: name });
  }

  private askFor(name: string) {
    this.ask({
      ...{ id: name, kind: "text", label: name },
      hint: "The file needs a value for this.",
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

  /** A folder in the data of the app, by where it was before. */
  private folderFor(key: string, wanted: string): string {
    const known = this.folders.get(key);
    if (known) return known;
    const start = plainName(wanted);
    let name = start;
    const taken = () => [...this.folders.values()];
    for (let i = 2; taken().includes(`\${APP_DATA}/${name}`); i++) {
      name = `${start}-${i}`;
    }
    const path = `\${APP_DATA}/${name}`;
    this.folders.set(key, path);
    return path;
  }

  private takeVolumes() {
    const declared = new Map(pairsOf(this.root.get("volumes", true)));
    const moved = new Set<string>();
    for (const { name, service } of this.services) {
      const volumes = service.get("volumes", true) as unknown;
      for (const [i, entry] of itemsOf(volumes).entries()) {
        const parts = partsOf(entry);
        if (!parts) continue;
        const next = this.placeFor(
          name,
          parts,
          declared.get(parts.source ?? ""),
        );
        if (!next) continue;
        if (next.isMoved) moved.add(next.source);
        const options = next.isFile
          ? ["ro"]
          : parts.options.filter((one) => one !== "nocopy");
        if (isMap(entry)) {
          setEntry(entry, "type", textNode("bind"));
          setEntry(entry, "source", textNode(next.source));
          entry.delete("volume");
          if (next.isFile) setEntry(entry, "read_only", new Scalar("true"));
          continue;
        }
        const text = [next.source, parts.target, options.join(",")];
        const node = textNode(text.filter(Boolean).join(":"));
        if (isScalar(entry)) node.comment = entry.comment;
        (volumes as { items: unknown[] }).items[i] = node;
      }
    }
    this.root.delete("volumes");
    if (moved.size > 0) {
      this.change(
        `The app has its own ${moved.size === 1 ? "folder" : "folders"} for data: ${listed([...moved].map((path) => path.slice("${APP_DATA}/".length)))}.`,
        `${inData} For large files, write a folder on a pool into the file, such as /mnt/${this.options.pools[0] ?? "tank"}/photos.`,
      );
    }
  }

  /** Where something that a service mounts is from now on. Undefined when it stays as it is. */
  private placeFor(
    service: string,
    { type, source = "", target }: Parts,
    declared: unknown,
  ): { source: string; isMoved?: true; isFile?: true } | undefined {
    if (type === "volume") {
      const options = isMap(declared)
        ? (declared.get("driver_opts", true) as unknown)
        : undefined;
      if (isMap(options)) {
        const device = textOf(options.get("device", true));
        if (!device?.startsWith("/")) {
          this.wrong(
            `Docker would get "${source}" from somewhere else in the network. Write a folder of the machine in its place, such as /mnt/tank/files.`,
          );
          return undefined;
        }
        return this.placeOnMachine(device, target);
      }
      const key = source || `${service} ${target}`;
      const wanted = source || posix.basename(target);
      return { source: this.folderFor(key, wanted), isMoved: true };
    }
    const unknown = /^\{\{(\w+)\}\}$/.exec(source)?.[1];
    if (source.includes("{{") || source === "" || /^~|\$/.test(source)) {
      return this.placeOnMachine(unknown ? `\${${unknown}}` : source, target);
    }
    // Such as a file in /etc, which is another one on each machine.
    if (/^\/(etc|root|home|opt|srv)\//.test(source) && isFile(source, target)) {
      return this.fileFor(source);
    }
    if (source.startsWith("/")) {
      const isKept =
        isDevice(source) ||
        isSystem(source) ||
        this.options.pools.some((pool) => source.startsWith(`/mnt/${pool}/`));
      return isKept ? undefined : this.placeOnMachine(source, target);
    }
    const path = posix.normalize(source);
    if (path.startsWith("..")) return this.placeOnMachine(source, target);
    if (isFile(path, target)) return this.fileFor(path);
    const wanted = path === "." ? posix.basename(target) : path;
    return { source: this.folderFor(`./${path}`, wanted), isMoved: true };
  }

  /** A folder that only whoever has the file knows. */
  private placeOnMachine(source: string, target: string) {
    if (isFile(source, target)) return this.fileFor(source);
    const known = this.folders.get(source);
    if (known) return { source: known };
    const id = `folder_${this.questions.filter(({ kind }) => kind === "folder").length + 1}`;
    this.ask({
      ...{ id, kind: "folder", label: `Folder for ${target}` },
      hint: `The file says ${source.replaceAll("{{", "${").replaceAll("}}", "}")}.`,
      ...(source.startsWith("/mnt/") && { default: source }),
    });
    this.folders.set(source, `{{${id}}}`);
    return { source: `{{${id}}}` };
  }

  /** A single file that has to be next to the Compose file. Its content is asked for. */
  private fileFor(path: string) {
    const known = this.folders.get(path);
    if (known) return { source: known, isFile: true as const };
    const start = plainName(posix.basename(path));
    const taken = () => [...this.files.keys()];
    let name = start;
    for (let i = 2; taken().includes(`files/${name}`); i++) {
      name = `${i}-${start}`;
    }
    const id = `file_${this.files.size + 1}`;
    this.files.set(`files/${name}`, id);
    this.folders.set(path, `./files/${name}`);
    this.ask({
      ...{ id, kind: "file", label: `What is in ${posix.basename(path)}` },
      hint: "The app reads this file. It goes into Git as it is, so leave out passwords.",
    });
    this.change(
      `The file ${posix.basename(path)} is in Git next to the Compose file.`,
      "The app can only read it. Change it in the settings of the app.",
    );
    return { source: `./files/${name}`, isFile: true as const };
  }

  private takeNetworks() {
    const networks = this.root.get("networks", true) as unknown;
    if (!isMap(networks)) return;
    const outside = pairsOf(networks)
      .filter(([key, value]) => {
        const external = isMap(value) ? value.get("external", true) : undefined;
        const isExternal =
          isMap(external) || /^(true|yes|on)$/i.test(textOf(external) ?? "");
        return isExternal || key === "proxy";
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
      const user = textOf(service.get("user", true)) ?? facts.user ?? "";
      const [, uid, gid = uid] = /^(\d+)(?::(\d+))?$/.exec(user) ?? [];
      if (uid && uid !== "0") this.owner ??= `${uid}:${gid}`;
      for (const path of this.looseFolders(service, facts.volumes)) {
        const wanted = `${name}-${posix.basename(path)}`;
        const source = this.folderFor(`${name} ${path}`, wanted);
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

/** The names that the agent has a value for. */
const ownVariables = ["TZ"];

/** `$$`, `$NAME` and `${NAME:-value}`, also with another variable in the value. */
const variable =
  /\$(?:\$|([A-Za-z_]\w*)|\{([A-Za-z_]\w*)(?:(:?[-+?])((?:[^{}]|\{[^{}]*\})*))?\})/g;

/** Outside of the settings, nobody can tell for sure what is a password. */
function hasTypedPassword(service: YAMLMap): boolean {
  return ["command", "entrypoint"].some((key) => {
    const node = service.get(key, true) as unknown;
    const words = isSeq(node) ? node.items : [node];
    return /pass(word|wd)?\b[\s=:]+(?![\s$-])\S{3}|(secret|token|api-?key)[=:](?!\$)\S{3}/i.test(
      words.map((one) => textOf(one) ?? "").join(" "),
    );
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
