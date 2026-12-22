import {
  type Document,
  isMap,
  isPair,
  isScalar,
  isSeq,
  type Node,
  Pair,
  parseDocument,
  Scalar,
  visit,
  YAMLMap,
  YAMLSeq,
} from "yaml";

/** An app that the den can install, as docs/templates.md describes it. */
export type Template = {
  id: string;
  name: string;
  description: string;
  group: string;
  icon: string;
  website: string;
  /** The service that people open, and where it listens inside. */
  service: string;
  port: number;
  /** What to do first after the install. */
  after?: string;
  /** Until that is done, strangers could get in. */
  afterIsImportant?: true;
  data: {
    /** Made inside the folder of the app before its first start. */
    folders: string[];
    /** "user:group" for that folder and the ones in it. Without it, they belong to root. */
    owner?: string;
  };
  questions: Question[];
  secrets: Secret[];
  compose: string;
};

export type QuestionKind =
  "folder" | "text" | "password" | "choice" | "time-zone";
export type Question = {
  id: string;
  kind: QuestionKind;
  label: string;
  hint?: string;
  default?: string;
  /** Only a choice has them. */
  options?: { value: string; label: string }[];
  optional?: true;
};

/** A value of letters and digits that the den makes up. */
export type Secret = { name: string; length: number };

/** What is wrong with the answer to the question with this id. */
export type AnswerProblem = { id: string; text: string };

/** The den fills these in itself. */
const ownPlaceholders = ["data", "url", "host", "time_zone"];
const placeholder = /\{\{(.*?)\}\}/gs;

/** A password is kept outside of Git under this name, like a secret. */
export const passwordName = (id: string): string => id.toUpperCase();

/** Throws an error with a sentence for the author of the template. */
export function parseTemplate(
  id: string,
  toml: string,
  compose: string,
): Template {
  try {
    return readTemplate(id, toml, compose);
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    throw new Error(`Template ${id}: ${text}`, { cause: error });
  }
}

function readTemplate(id: string, toml: string, compose: string): Template {
  must(/^[a-z0-9][a-z0-9-]*$/.test(id), "Its folder needs a plain name.");
  const file = reader(parseToml(toml), "template.toml");
  const data = reader(file.table("data"), "[data]");
  const template: Template = {
    id,
    name: file.text("name"),
    description: file.text("description"),
    group: file.text("group"),
    icon: file.text("icon"),
    website: file.text("website"),
    service: file.text("service"),
    port: file.number("port"),
    after: file.optionalText("after"),
    ...(file.flag("after_is_important") && { afterIsImportant: true }),
    data: { folders: data.texts("folders"), owner: data.optionalText("owner") },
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
    compose,
  };
  data.end();
  file.end();
  checkFacts(template);
  checkNames(template);
  checkCompose(template);
  return template;
}

function parseToml(toml: string): unknown {
  try {
    return Bun.TOML.parse(toml);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`template.toml isn't valid TOML: ${reason}`, {
      cause: error,
    });
  }
}

function must(condition: unknown, text: string): asserts condition {
  if (!condition) throw new Error(text);
}

type Data = Record<string, unknown>;
const isData = (value: unknown): value is Data =>
  typeof value === "object" && value !== null && !Array.isArray(value);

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
        typeof value === "number" && Number.isInteger(value),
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
    texts(key: string): string[] {
      const value = take(key) ?? [];
      must(
        Array.isArray(value) && value.every((one) => typeof one === "string"),
        `"${key}" in ${place} has to be a list of texts.`,
      );
      return value;
    },
    table(key: string): unknown {
      const value = take(key) ?? {};
      must(isData(value), `"${key}" in ${place} has to be a table.`);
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

const questionKinds: QuestionKind[] = [
  "folder",
  "text",
  "password",
  "choice",
  "time-zone",
];

function readQuestion(entry: unknown): Question {
  const id = reader(entry, "[[question]]").text("id");
  const place = `the question "${id}"`;
  const table = reader(entry, place);
  const kind = table.text("kind") as QuestionKind;
  must(
    questionKinds.includes(kind),
    `"${kind}" isn't a kind of question. Use ${questionKinds.join(", ")}.`,
  );
  const options = table.tables("options").map((one) => {
    const option = reader(one, `the options of ${place}`);
    const read = { value: option.text("value"), label: option.text("label") };
    option.end();
    return read;
  });
  const isOptional = table.flag("optional");
  const question: Question = {
    id: table.text("id"),
    kind,
    label: table.text("label"),
    hint: table.optionalText("hint"),
    default: table.optionalText("default"),
    ...(options.length > 0 && { options }),
    ...(isOptional && { optional: true }),
  };
  table.end();

  must(
    (kind === "choice") === options.length > 0,
    kind === "choice"
      ? `A choice needs options, and ${place} has none.`
      : `Only a choice has options, and ${place} isn't one.`,
  );
  if (kind === "password") {
    must(!isOptional, `A password can't be optional, but ${place} is.`);
    must(
      question.default === undefined,
      `A password can't have a default, but ${place} has one.`,
    );
  }
  if (question.default !== undefined) {
    const problem = problemWith(question, question.default);
    must(!problem, `The default of ${place} isn't allowed. ${problem}`);
  }
  return question;
}

function checkFacts(template: Template) {
  const { description, icon, website, port, data, secrets } = template;
  must(!description.endsWith("."), `"description" can't end with a period.`);
  must(
    template.after !== undefined || !template.afterIsImportant,
    `"after_is_important" needs a sentence in "after".`,
  );
  must(
    /^[a-z0-9-]+\.(png|svg|webp)$/.test(icon),
    `"icon" has to be a file name such as jellyfin.png.`,
  );
  must(
    website.startsWith("https://") && URL.canParse(website),
    `"website" has to be an address that starts with https://.`,
  );
  must(port >= 1 && port <= 65535, `"port" has to be from 1 to 65535.`);
  must(
    data.owner === undefined || /^\d+:\d+$/.test(data.owner),
    `"owner" has to be two numbers such as 1000:1000.`,
  );
  for (const folder of data.folders) {
    must(
      /^[a-z0-9][\w-]*(\/[a-z0-9][\w-]*)*$/i.test(folder),
      `"${folder}" in "folders" has to be a plain name such as config.`,
    );
  }
  for (const { name, length } of secrets) {
    must(
      /^[A-Z][A-Z0-9_]*$/.test(name),
      `The secret "${name}" needs a name in capitals, such as DB_PASSWORD.`,
    );
    must(
      length >= 16 && length <= 128,
      `The length of the secret ${name} has to be from 16 to 128.`,
    );
  }
}

function checkNames({ questions, secrets, data }: Template) {
  for (const { id } of questions) {
    must(
      /^[a-z][a-z0-9_]*$/.test(id),
      `The question "${id}" needs an id of small letters, digits and "_".`,
    );
    must(
      !ownPlaceholders.includes(id),
      `The question "${id}" needs another id, because the den fills in {{${id}}} itself.`,
    );
  }
  for (const [names, what] of [
    [questions.map(({ id }) => id), "question"],
    [variablesOf({ questions, secrets }), "secret or password"],
    [data.folders, "folder"],
  ] as const) {
    const twice = names.find((name, i) => names.indexOf(name) !== i);
    must(twice === undefined, `There are two of the ${what} "${twice}".`);
  }
}

/** The names of everything that is kept outside of Git. */
function variablesOf({
  questions,
  secrets,
}: Pick<Template, "questions" | "secrets">): string[] {
  return [
    ...secrets.map(({ name }) => name),
    ...questions
      .filter(({ kind }) => kind === "password")
      .map(({ id }) => passwordName(id)),
  ];
}

/** What the den adds itself, or what would keep data where nobody finds it. */
const refusedKeys: Record<string, string> = {
  build: "needs an image instead of build",
  container_name: "can't have a container_name",
  env_file: "can't have an env_file. Use environment",
  labels: "can't have labels, because the den adds them",
  network_mode: "can't have a network_mode",
  networks: "can't have networks, because the den adds them",
  ports: "can't have ports, because the den adds them",
};

function checkCompose(template: Template) {
  const { compose, questions, data } = template;
  const document = parse(compose, "compose.yaml");
  const texts: string[] = [];
  visit(document, {
    Alias() {
      throw new Error("compose.yaml can't have anchors and aliases.");
    },
    Pair(_, { key }) {
      must(
        isScalar(key),
        "compose.yaml needs quotes around values that start with {{.",
      );
      must(
        !String(key.value).includes("{{"),
        `"${key.value}" in compose.yaml is a name, and only values can have placeholders.`,
      );
    },
    Scalar(key, { value }) {
      if (key !== "key") texts.push(String(value ?? ""));
    },
  });

  const file = document.toJS() as unknown;
  must(
    isData(file) && isData(file.services),
    "compose.yaml needs a list of services.",
  );
  const extra = Object.keys(file).find((key) => key !== "services");
  must(
    extra === undefined,
    `compose.yaml can only have "services", but it has "${extra}" too.`,
  );
  must(
    template.service in file.services,
    `There's no service "${template.service}" in compose.yaml.`,
  );

  const used = new Set(
    texts.flatMap((text) =>
      [...text.matchAll(placeholder)].map(([, name = ""]) => name),
    ),
  );
  const answers = questions.filter(({ kind }) => kind !== "password");
  for (const name of used) {
    const isPassword = questions.some(
      ({ id, kind }) => id === name && kind === "password",
    );
    must(
      !isPassword,
      `{{${name}}} is a password. Write \${${passwordName(name)}} instead, so that it stays out of Git.`,
    );
    must(
      ownPlaceholders.includes(name) || answers.some(({ id }) => id === name),
      `There's no question for {{${name}}}.`,
    );
  }
  for (const { id } of answers) {
    must(used.has(id), `The question "${id}" isn't used in compose.yaml.`);
  }

  const declared = variablesOf(template);
  const variables = texts.flatMap(variablesIn).map(({ name }) => name);
  for (const name of variables) {
    must(
      declared.includes(name),
      `\${${name}} is neither a secret nor a password of the template.`,
    );
  }
  for (const name of declared) {
    must(variables.includes(name), `\${${name}} isn't used in compose.yaml.`);
  }

  const mounted = Object.entries(file.services).flatMap(([name, service]) => {
    must(isData(service), `The service ${name} needs an image.`);
    return checkService(name, service, template);
  });
  for (const folder of data.folders) {
    must(
      mounted.includes(folder),
      `The folder "${folder}" isn't used in compose.yaml.`,
    );
  }
}

/** Returns the folders of the app's data that the service uses. */
function checkService(
  name: string,
  service: Data,
  { data, questions }: Template,
): string[] {
  for (const [key, text] of Object.entries(refusedKeys)) {
    must(!(key in service), `The service ${name} ${text}.`);
  }
  const { image, healthcheck, restart, volumes = [] } = service;
  must(typeof image === "string", `The service ${name} needs an image.`);
  const tag = /:([^:/@]+)(?:@[^@]+)?$/.exec(image)?.[1];
  must(
    tag && tag !== "latest" && /\d/.test(tag),
    `The image of ${name} needs an exact version, such as ${image.replace(/:[^:/]*$/, "")}:1.2.3.`,
  );
  must(
    isData(healthcheck) && healthcheck.test,
    `The service ${name} needs a health check.`,
  );
  must(
    restart === "unless-stopped",
    `The service ${name} needs "restart: unless-stopped".`,
  );
  must(
    Array.isArray(volumes),
    `The volumes of ${name} have to be a list of texts.`,
  );
  return volumes.flatMap((volume: unknown) => {
    must(
      typeof volume === "string",
      `The volumes of ${name} have to be written in one line each.`,
    );
    const [, source = "", folder] =
      /^\{\{(\w+)\}\}(?:\/([^:]*))?:\//.exec(volume) ?? [];
    if (source === "data") {
      must(
        folder !== undefined && data.folders.includes(folder),
        `"${volume}" of ${name} needs a folder that is listed in "folders".`,
      );
      return [folder];
    }
    must(
      questions.some(({ id, kind }) => id === source && kind === "folder"),
      `"${volume}" of ${name} has to start with {{data}} or with the folder of a question.`,
    );
    return [];
  });
}

/**
 * Numbers and words such as "true" stay the characters that the file has. Otherwise 0440 would come out
 * as 440.
 */
function parse(text: string, name: string): Document.Parsed {
  const document = parseDocument(text, {
    schema: "failsafe",
    customTags: ["null"],
  });
  const [mistake] = document.errors;
  must(!mistake, `${name} isn't valid YAML. ${mistake?.message}`);
  return document;
}

const write = (document: Document): string =>
  document.toString({ lineWidth: 0, flowCollectionPadding: false });

/** Words, numbers, dates and times that some reader of YAML would make something else of. */
const special =
  /^(|y|n|yes|no|on|off|true|false|null|~|=|<<|[-+.]?\d.*|[-+]?\.(inf|nan))$/i;

/** Sets a text that comes out as exactly this text. */
function setText(node: Scalar, value: string): Scalar {
  node.value = value;
  const isBlock =
    node.type === Scalar.BLOCK_LITERAL || node.type === Scalar.BLOCK_FOLDED;
  const needsQuotes =
    special.test(value) || /[\p{Cc}\p{Zl}\p{Zp}\uFEFF]/u.test(value);
  if (!isBlock || /[^\P{Cc}\n]/u.test(value)) {
    node.type = needsQuotes ? Scalar.QUOTE_DOUBLE : Scalar.PLAIN;
  }
  return node;
}

const textNode = (value: string) => setText(new Scalar(value), value);

/** Compose takes a single dollar sign for the start of a name. */
const escapeDollars = (value: string) => value.replaceAll("$", "$$$$");

/**
 * Fills in the placeholders. `values` needs one for each of them. An empty one removes the entry in which
 * it stands.
 */
export function renderCompose(
  compose: string,
  values: Record<string, string>,
): string {
  const document = parse(compose, "The Compose file");
  visit(document, {
    Scalar(key, node) {
      if (key === "key" || typeof node.value !== "string") return undefined;
      const text = node.value;
      const names = [...text.matchAll(placeholder)].map(
        ([, name = ""]) => name,
      );
      if (names.length === 0) return undefined;
      const missing = names.find((name) => !Object.hasOwn(values, name));
      must(missing === undefined, `There's no value for {{${missing}}}.`);
      if (names.some((name) => values[name] === "")) {
        node.value = removed;
        return undefined;
      }
      setText(
        node,
        text.replace(placeholder, (_, name: string) =>
          escapeDollars(values[name]!),
        ),
      );
      return undefined;
    },
  });
  prune(document.contents);
  return write(document);
}

const removed = Symbol("removed");

/** Removes the marked entries, and lists that have become empty through that. */
function prune(node: unknown): boolean {
  if (isScalar(node)) return node.value === removed;
  if ((!isMap(node) && !isSeq(node)) || node.items.length === 0) return false;
  if (isMap(node)) {
    node.items = node.items.filter(({ value }) => !prune(value));
  } else {
    node.items = node.items.filter((one) => !prune(one));
  }
  return node.items.length === 0;
}

const maxLength: Record<QuestionKind, number> = {
  folder: 500,
  text: 200,
  password: 200,
  choice: 200,
  "time-zone": 100,
};

/** What is wrong with the answers, in sentences for people. */
export function checkAnswers(
  { questions }: Pick<Template, "questions">,
  answers: Record<string, string>,
): AnswerProblem[] {
  const unknown = Object.keys(answers)
    .filter((id) => !questions.some((question) => question.id === id))
    .map((id) => ({ id, text: "This app doesn't ask for this." }));
  const problems = questions.flatMap((question) => {
    const { id } = question;
    const answer = Object.hasOwn(answers, id) ? answers[id] : "";
    const text = problemWith(question, answer);
    return text ? [{ id, text }] : [];
  });
  return [...problems, ...unknown];
}

function problemWith(
  { kind, options, optional }: Question,
  answer: unknown,
): string | undefined {
  if (typeof answer !== "string") return "This has to be text.";
  if (answer.trim() === "") {
    // Spaces alone would count as an answer when the file is written.
    if (optional && answer === "") return undefined;
    if (kind === "choice") return "Choose one.";
    return kind === "folder" ? "Choose a folder." : "This can't be empty.";
  }
  if (answer.length > maxLength[kind]) {
    return `Use at most ${maxLength[kind]} characters.`;
  }
  if (/[\p{Cc}\p{Zl}\p{Zp}]/u.test(answer)) {
    return "Leave out line breaks and tabs.";
  }
  switch (kind) {
    case "folder":
      return problemWithFolder(answer);
    case "password":
      return answer.length < 8 ? "Use at least 8 characters." : undefined;
    case "choice":
      return options?.some(({ value }) => value === answer)
        ? undefined
        : "Choose one of the options.";
    case "time-zone":
      return isTimeZone(answer)
        ? undefined
        : "Use a time zone such as Europe/Berlin.";
    case "text":
      return undefined;
  }
}

/** Places of the operating system, where an app could break the machine or take it over. */
const systemFolders = [
  "/bin",
  "/boot",
  "/dev",
  "/etc",
  "/lib",
  "/lib32",
  "/lib64",
  "/proc",
  "/run",
  "/sbin",
  "/sys",
  "/usr",
  "/var/lib/docker",
  "/var/run",
];

function problemWithFolder(path: string): string | undefined {
  if (!path.startsWith("/")) return "Start with a slash, as in /mnt/media.";
  if (path !== path.trim()) return "Leave out the space at the end.";
  if (path.includes(":")) return "Choose a folder without a colon in its name.";
  const steps = path.split("/").filter((step) => step !== "" && step !== ".");
  if (steps.includes("..")) return "Leave out the two dots.";
  const clean = `/${steps.join("/")}`;
  const isSystem = systemFolders.some(
    (folder) => clean === folder || clean.startsWith(`${folder}/`),
  );
  // These hold system folders, so they would bring them along.
  if (isSystem || ["/", "/var", "/var/lib"].includes(clean)) {
    return "This folder belongs to the system. Choose another one.";
  }
  return undefined;
}

function isTimeZone(zone: string): boolean {
  // Offsets such as +02:00 are valid here, but not in an app.
  if (!/^[A-Z]/.test(zone)) return false;
  try {
    const { timeZone } = new Intl.DateTimeFormat("en", {
      timeZone: zone,
    }).resolvedOptions();
    // Apps look for a file with this name, so capitals matter.
    return zone === timeZone || zone.toLowerCase() !== timeZone.toLowerCase();
  } catch {
    return false;
  }
}

export type Exposure = {
  labels: Record<string, string>;
  /** Networks that exist outside of the app. */
  networks?: string[];
  port?: { host: number; container: number };
};

/**
 * Makes one service reachable. It also takes files that people paste. Everything here is taken
 * literally, so a dollar sign in a label stays one.
 */
export function expose(
  compose: string,
  service: string,
  { labels, networks = [], port }: Exposure,
): string {
  const document = parse(compose, "The Compose file");
  resolveAliases(document);
  const root = document.contents;
  const services = isMap(root) ? root.get("services", true) : undefined;
  const target = isMap(services) ? services.get(service, true) : undefined;
  must(
    isMap(root) && isMap(target),
    `There's no service "${service}" in the Compose file.`,
  );
  addLabels(target, labels);
  if (networks.length > 0) addNetworks(root, target, service, networks);
  if (port) addPort(target, port);
  return write(document);
}

function addLabels(service: YAMLMap, labels: Record<string, string>) {
  const entries = Object.entries(labels);
  if (entries.length === 0) return;
  const list = collectionAt(service, "labels", () => new YAMLMap());
  for (const [name, plain] of entries) {
    const value = escapeDollars(plain);
    if (isMap(list)) {
      setEntry(list, name, textNode(value));
      continue;
    }
    list.items = list.items.filter(
      (item) => !isScalar(item) || String(item.value).split("=", 1)[0] !== name,
    );
    list.add(textNode(`${name}=${value}`));
  }
}

function addNetworks(
  root: YAMLMap,
  service: YAMLMap,
  name: string,
  networks: string[],
) {
  must(
    !service.has("network_mode"),
    `The service "${name}" has a network_mode, so it can't join a network.`,
  );
  const names = networks.map((network) => declareNetwork(root, network));
  const has = isFilled(service.get("networks", true));
  const list = collectionAt(service, "networks", () => new YAMLSeq());
  // A service that names its networks isn't in the default one anymore.
  for (const one of has ? names : ["default", ...names]) {
    if (isMap(list)) {
      if (!list.has(one)) list.add(new Pair(textNode(one), new Scalar(null)));
    } else if (
      !list.items.some((item) => isScalar(item) && item.value === one)
    ) {
      list.add(textNode(one));
    }
  }
}

/** Returns the name by which the file knows this network. */
function declareNetwork(root: YAMLMap, network: string): string {
  const isNew = !isFilled(root.get("networks", true));
  const declared = collectionAt(root, "networks", () => new YAMLMap());
  must(isMap(declared), `"networks" in the Compose file has to be a map.`);
  if (isNew) {
    const pair = declared && root.items.find(({ value }) => value === declared);
    if (pair && isScalar(pair.key)) pair.key.spaceBefore = true;
  }
  for (const { key, value } of declared.items) {
    if (!isScalar(key) || !isMap(value)) continue;
    const external = value.get("external");
    const isExternal =
      isMap(external) || /^(true|yes|on)$/i.test(`${external}`);
    const real =
      value.get("name") ??
      (isMap(external) ? external.get("name") : undefined) ??
      key.value;
    if (isExternal && real === network) return String(key.value);
  }
  let name = network;
  // The app has a network of its own with this name.
  while (declared.has(name)) name += "_outside";
  const entry = new YAMLMap();
  if (name !== network) setEntry(entry, "name", textNode(network));
  setEntry(entry, "external", new Scalar("true"));
  setEntry(declared, name, entry);
  return name;
}

function addPort(
  service: YAMLMap,
  { host, container }: { host: number; container: number },
) {
  const list = collectionAt(service, "ports", () => new YAMLSeq());
  must(isSeq(list), `"ports" in the Compose file has to be a list.`);
  const entry = `${host}:${container}`;
  if (list.items.some((item) => isScalar(item) && item.value === entry)) return;
  const node = new Scalar(entry);
  node.type = Scalar.QUOTE_DOUBLE;
  list.add(node);
}

const isFilled = (node: unknown): node is YAMLMap | YAMLSeq =>
  (isMap(node) || isSeq(node)) && node.items.length > 0;

/** The list or map under this key. An empty one makes way for a new one. */
function collectionAt(
  map: YAMLMap,
  key: string,
  create: () => YAMLMap | YAMLSeq,
): YAMLMap | YAMLSeq {
  const existing = map.get(key, true) as unknown;
  if (isFilled(existing)) return existing;
  const made = create();
  setEntry(map, key, made);
  return made;
}

function setEntry(map: YAMLMap, key: string, value: Node) {
  const pair = map.items.find(
    (one) => isScalar(one.key) && one.key.value === key,
  );
  if (pair) pair.value = value;
  else map.items.push(new Pair(textNode(key), value));
}

/**
 * Writes out what aliases and "<<" stand for. Otherwise a label for one service would also arrive at
 * those that borrow from it.
 */
function resolveAliases(document: Document.Parsed) {
  let hasAlias = false;
  visit(document, {
    Alias() {
      hasAlias = true;
      return visit.BREAK;
    },
  });
  if (!hasAlias) return;
  try {
    // Refuses aliases without an anchor, and those that would grow without an end.
    document.toJS();
  } catch (error) {
    throw new Error("The aliases in the Compose file can't be resolved.", {
      cause: error,
    });
  }
  visit(document, {
    Alias: (_, alias) => alias.resolve(document)!.clone() as Node,
  });
  visit(document, {
    Node(_, node) {
      if ("anchor" in node) delete node.anchor;
    },
  });
  visit(document, { Map: (_, map) => mergeInto(map) });
}

function mergeInto(map: YAMLMap) {
  const isMerge = ({ key }: Pair) => isScalar(key) && key.value === "<<";
  const merges = map.items.filter(isMerge);
  if (merges.length === 0) return;
  map.items = map.items.filter((pair) => !isMerge(pair));
  const sources = merges.flatMap(({ value }) =>
    isSeq(value) ? value.items : [value],
  );
  for (const source of sources) {
    if (!isMap(source)) continue;
    mergeInto(source);
    for (const pair of source.items) {
      if (isPair(pair) && !map.has(pair.key)) map.items.push(pair);
    }
  }
}

/**
 * The names of the variables that a Compose file needs from outside. One that has a default doesn't
 * count, and neither does one in a comment.
 */
export function secretsIn(text: string): string[] {
  const document = parseDocument(text, { schema: "failsafe" });
  const texts: string[] = [];
  if (document.errors.length > 0) texts.push(text);
  else {
    visit(document, {
      Scalar(key, { value }) {
        if (key !== "key") texts.push(String(value));
      },
    });
  }
  const names = texts
    .flatMap(variablesIn)
    .filter(({ isNeeded }) => isNeeded)
    .map(({ name }) => name);
  return [...new Set(names)];
}

type Variable = { name: string; isNeeded: boolean };

/** Finds `$NAME`, `${NAME}` and `${NAME:-${OTHER}}`. */
function variablesIn(text: string): Variable[] {
  const found: Variable[] = [];
  const start = /\$(?:(\$)|(\w+)|\{([A-Za-z_]\w*)(:?[-+?])?)/g;
  for (const [, dollar, plain, name, operator] of text.matchAll(start)) {
    if (dollar) continue;
    if (plain !== undefined) {
      if (/^\D/.test(plain)) found.push({ name: plain, isNeeded: true });
    } else if (name !== undefined) {
      found.push({ name, isNeeded: !operator || operator.endsWith("?") });
    }
  }
  return found;
}
