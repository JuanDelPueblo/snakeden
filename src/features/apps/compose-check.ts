import {
  type Document,
  isCollection,
  isMap,
  isNode,
  isScalar,
  LineCounter,
  type Node,
  type Pair,
  parseDocument,
  visit,
} from "yaml";

export type Mistake = {
  /** As `gitFile` writes it. */
  file: string;
  /** Undefined when it is about the file as a whole. */
  line?: number;
  /** A sentence for people. */
  text: string;
};
type File = { file: string; text: string };
type Path = (string | number)[];
type Data = Record<string, unknown>;

/**
 * What Compose refuses in the files of one app, as far as that can be told without Docker. A mistake
 * that `before` has too doesn't count: the app runs with it, so it can't be one, or it has nothing to do
 * with this change.
 */
export function findMistakes(files: File[], before: File[]): Mistake[] {
  const old = new Set(check(before).map(({ file, text }) => `${file} ${text}`));
  return check(files).filter(({ file, text }) => !old.has(`${file} ${text}`));
}

const topKeys = words(
  "configs include models name networks secrets services version volumes",
);
/** From the Compose specification, as Docker Compose 5.1 knows it. */
const serviceKeys = words(
  `annotations attach blkio_config build cap_add cap_drop cgroup cgroup_parent command configs
  container_name cpu_count cpu_percent cpu_period cpu_quota cpu_rt_period cpu_rt_runtime cpu_shares cpus
  cpuset credential_spec depends_on deploy develop device_cgroup_rules devices dns dns_opt dns_search
  domainname entrypoint env_file environment expose extends external_links extra_hosts gpus group_add
  healthcheck hostname image init ipc isolation label_file labels links logging mac_address mem_limit
  mem_reservation mem_swappiness memswap_limit models network_mode networks oom_kill_disable
  oom_score_adj pid pids_limit platform ports post_start pre_stop privileged profiles provider
  pull_policy pull_refresh_after read_only restart runtime scale secrets security_opt shm_size
  stdin_open stop_grace_period stop_signal storage_opt sysctls tmpfs tty ulimits use_api_socket user
  userns_mode uts volumes volumes_from working_dir`,
);

function words(text: string): Set<string> {
  return new Set(text.split(/\s+/));
}

const yamlMistakes: Record<string, string> = {
  BAD_ALIAS: "This refers to an anchor that doesn't exist.",
  BAD_INDENT:
    "This line isn't indented like the ones above, or a bracket is still open.",
  BLOCK_AS_IMPLICIT_KEY:
    "This value needs quotes, or the next line isn't indented correctly.",
  DUPLICATE_KEY: "This name is used twice.",
  MISSING_CHAR: "A quote, a bracket or a colon is missing here.",
  TAB_AS_INDENT: "This line starts with a tab. Use spaces.",
};

function check(files: File[]): Mistake[] {
  const mistakes: Mistake[] = [];
  const readable: { file: string; data: Data; report: Report }[] = [];
  for (const { file, text } of files) {
    const lines = new LineCounter();
    const document = parseDocument(text, { lineCounter: lines, merge: true });
    const lineAt = (offset: number) => lines.linePos(offset).line;
    // Those after the first one mostly follow from it.
    for (const { code, pos } of document.errors.slice(0, 1)) {
      mistakes.push({
        file,
        line: lineAt(pos[0]),
        text: yamlMistakes[code] ?? "This isn't valid YAML.",
      });
    }
    if (document.errors.length > 0) continue;
    // Compose takes these away, whatever value they have.
    visit(document, {
      Pair: (_, { value }) =>
        isNode(value) && value.tag === "!reset" ? visit.REMOVE : undefined,
    });
    let data: unknown;
    try {
      data = document.toJS();
    } catch {
      // For example an alias without an anchor, or one that would grow without an end.
      mistakes.push({
        file,
        text: "The aliases in this file can't be resolved.",
      });
      continue;
    }
    if (!isData(data)) {
      mistakes.push({ file, text: "The file needs a list of services." });
      continue;
    }
    const report: Report = (path, sentence) =>
      mistakes.push({
        file,
        line: lineAt(positionOf(document, path)),
        text: sentence,
      });
    readable.push({ file, data, report });
  }
  // A file can name what another one defines. With one of them unreadable, nobody can tell.
  const isWhole = readable.length === files.length;
  const all = readable.map(({ data }) => data);
  const names = (key: string) =>
    new Set(all.flatMap((data) => Object.keys(asData(data[key]))));
  const known: Known = {
    isWhole: isWhole && all.every((data) => !("include" in data)),
    isOnly: files.length === 1,
    services: names("services"),
    volumes: names("volumes"),
    networks: names("networks").add("default"),
    secrets: names("secrets"),
    configs: names("configs"),
  };
  for (const { data, report } of readable) checkFile(data, known, report);
  const [first] = files;
  if (
    first &&
    isWhole &&
    all.every((data) => !data.services && !data.include)
  ) {
    mistakes.push({
      file: first.file,
      text: "The file needs a list of services.",
    });
  }
  return mistakes;
}

type Report = (path: Path, text: string) => void;
type Known = Record<
  "services" | "volumes" | "networks" | "secrets" | "configs",
  Set<string>
> & { isWhole: boolean; isOnly: boolean };

function checkFile(data: Data, known: Known, report: Report) {
  for (const key of Object.keys(data)) {
    if (!topKeys.has(key) && !key.startsWith("x-")) {
      report([key], `"${key}" isn't allowed here.`);
    }
  }
  checkDollars(data, [], report);
  const { services } = data;
  if (services === undefined || services === null) return;
  if (!isData(services)) {
    return report(
      ["services"],
      "This has to be a list of services with names.",
    );
  }
  for (const [name, service] of Object.entries(services)) {
    if (name.startsWith("x-")) continue;
    const at = ["services", name];
    if (!/^[\w.-]+$/.test(name)) {
      report(at, `"${name}" can't be the name of a service.`);
    }
    if (!isData(service)) {
      report(at, `The service ${name} needs an image.`);
      continue;
    }
    checkService(name, service, known, (path, text) =>
      report([...at, ...path], text),
    );
  }
}

function checkService(
  name: string,
  service: Data,
  known: Known,
  report: Report,
) {
  for (const key of Object.keys(service)) {
    if (!serviceKeys.has(key) && !key.startsWith("x-")) {
      report([key], `"${key}" isn't allowed here.`);
    }
  }
  const hasSource = ["image", "build", "extends", "provider"].some(
    (key) => service[key],
  );
  if (!hasSource && known.isOnly && known.isWhole) {
    report([], `The service ${name} needs an image.`);
  }
  if ("image" in service && !isText(service.image)) {
    report(["image"], "This has to be the name of an image.");
  }
  if (isText(service.image) && /\s/.test(service.image)) {
    report(["image"], "The name of an image can't have spaces.");
  }
  checkEnvironment(service.environment, report);
  checkVolumes(service.volumes, known, report);
  checkPorts(service.ports, report);

  if (!known.isWhole) return;
  for (const [key, kind, word] of [
    ["depends_on", "services", "service"],
    ["networks", "networks", "network"],
    ["secrets", "secrets", "secret"],
    ["configs", "configs", "config"],
  ] as const) {
    const value = service[key];
    const used = Array.isArray(value)
      ? value.map((one) => (isData(one) ? one.source : one))
      : Object.keys(asData(value));
    for (const [index, one] of used.entries()) {
      if (typeof one !== "string" || one.includes("$")) continue;
      if (known[kind].has(one)) continue;
      const place = Array.isArray(value) ? index : one;
      report([key, place], `There's no ${word} "${one}".`);
    }
  }
}

const notList = (value: unknown, what: string) =>
  value === null
    ? `This list of ${what} is empty. Add an entry, or remove the line.`
    : `This has to be a list of ${what}.`;

function checkEnvironment(value: unknown, report: Report) {
  const at = "environment";
  if (value === undefined) return;
  if (Array.isArray(value)) {
    for (const [index, entry] of value.entries()) {
      if (typeof entry !== "string") {
        report([at, index], "This has to look like NAME=value.");
      } else if (/^\s*=/.test(entry) || entry === "") {
        report([at, index], "This setting needs a name.");
      }
    }
    return;
  }
  if (!isData(value)) {
    return report([at], notList(value, "settings"));
  }
  for (const [name, one] of Object.entries(value)) {
    if (name === "") report([at, name], "This setting needs a name.");
    else if (typeof one === "object" && one !== null) {
      report([at, name], `The value of ${name} has to be text or a number.`);
    }
  }
}

function checkVolumes(value: unknown, known: Known, report: Report) {
  const at = "volumes";
  if (value === undefined) return;
  if (!Array.isArray(value)) {
    return report([at], notList(value, "folders"));
  }
  const targets = new Set<string>();
  for (const [index, entry] of value.entries()) {
    const path = [at, index];
    let source: unknown;
    let target: unknown;
    if (typeof entry === "string") {
      if (entry.includes("$")) continue;
      const pieces = entry.split(":");
      // A drive letter of Windows is a piece of its own.
      if (/^[A-Za-z]:[\\/]/.test(entry)) continue;
      if (pieces.length > 3 || pieces.some((piece) => piece === "")) {
        report(path, "This has to look like /on/the/machine:/in/the/app.");
        continue;
      }
      // Without a place on the machine, Docker makes one of its own.
      if (pieces.length === 1) target = pieces[0];
      else [source, target] = pieces;
    } else if (isData(entry)) {
      if (!isText(entry.type)) {
        report(path, "This folder needs a type.");
        continue;
      }
      target = entry.target;
      if (entry.type === "volume") source = entry.source;
      if (entry.type === "bind" && !entry.source) {
        report(path, "This folder needs a source.");
      }
    } else {
      report(path, "This has to look like /on/the/machine:/in/the/app.");
      continue;
    }
    if (typeof target === "string" && !target.includes("$")) {
      if (!target.startsWith("/")) {
        report(path, "The folder in the app has to start with a slash.");
      }
      const clean = target.replace(/\/+$/, "");
      if (targets.has(clean)) {
        report(path, `Two folders lead to ${target} in the app.`);
      }
      targets.add(clean);
    }
    const isName = typeof source === "string" && /^[^/.~$]/.test(source);
    if (isName && known.isWhole && !known.volumes.has(source as string)) {
      report(
        path,
        `"${source as string}" is neither a full path nor listed under "volumes" at the end of the file.`,
      );
    }
  }
}

const number = String.raw`\d{1,5}(?:-\d{1,5})?`;
const port = new RegExp(
  String.raw`^(?:(?:(?:\[[\da-f:.]+\]|[\d.]+):)?(?:${number})?:)?${number}(?:/(?:tcp|udp|sctp))?$`,
  "i",
);

function checkPorts(value: unknown, report: Report) {
  const at = "ports";
  if (value === undefined) return;
  if (!Array.isArray(value)) {
    return report([at], notList(value, "addresses"));
  }
  for (const [index, entry] of value.entries()) {
    const path = [at, index];
    if (isData(entry)) {
      if (!("target" in entry)) {
        report(path, "This address needs a target.");
      } else if (!/^\d+$|\$/.test(String(entry.target))) {
        report(path, "The target of an address has to be a number.");
      }
      continue;
    }
    const text = String(entry);
    if (text.includes("$")) continue;
    const numbers = text.replace(/^[\d.]+\.\d+:/, "").match(/\d+/g) ?? [];
    if (!port.test(text) || numbers.some((one) => Number(one) > 65535)) {
      report(path, "This has to look like 8080:80, with numbers up to 65535.");
    }
  }
}

/** Compose puts a value in place of "${NAME}", and stops when there is no name in it. */
function checkDollars(value: unknown, path: Path, report: Report) {
  if (typeof value === "string") {
    const rest = value.replaceAll("$$", "").replace(nameBehindDollar, "");
    if (rest.includes("${")) {
      report(
        path,
        '"${" needs a name after it, as in "${NAME}". Write "$${" for the characters themselves.',
      );
    }
  } else if (Array.isArray(value)) {
    for (const [i, one] of value.entries())
      checkDollars(one, [...path, i], report);
  } else if (isData(value)) {
    for (const [key, one] of Object.entries(value)) {
      if (path.length > 0 || !key.startsWith("x-")) {
        checkDollars(one, [...path, key], report);
      }
    }
  }
}
const nameBehindDollar =
  /\$(?:[A-Za-z_]\w*|\{[A-Za-z_]\w*(?::?[-?+](?:[^{}]|\{[^{}]*\})*)?\})/g;

/** Where the entry at this path is, or the closest thing around it that the file itself has. */
function positionOf(document: Document, path: Path): number {
  let position = 0;
  let node: unknown = document.contents;
  for (const step of path) {
    if (!isCollection(node)) break;
    let next: unknown;
    if (isMap(node)) {
      const pair = (node.items as Pair[]).find(
        ({ key }) => isScalar(key) && String(key.value) === String(step),
      );
      if (!pair) break;
      const { key } = pair as Pair<Node>;
      position = key.range?.[0] ?? position;
      next = pair.value;
    } else {
      next = node.items[Number(step)];
      if (isNode(next)) position = next.range?.[0] ?? position;
    }
    node = next;
  }
  return position;
}

function isData(value: unknown): value is Data {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
const asData = (value: unknown): Data => (isData(value) ? value : {});
const isText = (value: unknown): value is string =>
  typeof value === "string" && value !== "";

/** The images that this change brings, by service. One with a name from elsewhere can't be told. */
export function changedImages(
  files: File[],
  before: File[],
): Record<string, string> {
  const imagesIn = (list: File[]) =>
    new Map(
      list.flatMap(({ text }) =>
        Object.entries(servicesIn(text)).flatMap(([name, service]) => {
          const { image } = asData(service);
          return isText(image) ? [[name, image] as const] : [];
        }),
      ),
    );
  const old = imagesIn(before);
  return Object.fromEntries(
    [...imagesIn(files)].filter(
      ([name, image]) => old.get(name) !== image && !image.includes("$"),
    ),
  );
}

function servicesIn(text: string): Data {
  const document = parseDocument(text, { merge: true });
  if (document.errors.length > 0) return {};
  try {
    return asData(asData(document.toJS()).services);
  } catch {
    return {};
  }
}

const secretName =
  /(^|_)(pass|jwt|salt|pepper|basic_?auth)(_|$)|passw(or)?d|passphrase|pwd|secret|token|credential|(^|_|api|private|access|encryption|license|master|signing)keys?(_|$)/i;
const isHarmless =
  /(^|_)(public|min|max)_|_(file|path|dir|url|id|length|expir\w*|ttl|enabled?)$/i;

/** Whether a setting looks like a password or a key, by its name. */
export const isSecret = (name: string, value: string) =>
  value !== "" &&
  !/^(true|false|yes|no|on|off|null|\d)$/i.test(value) &&
  secretName.test(name) &&
  !isHarmless.test(name);

const passwordPlaces = [
  // postgres://user:password@database. Not everybody writes an "@" in it as "%40".
  /(:\/\/[^\s/@:]*:)([^\s/]+)(?=@)/g,
  // user:password@tcp(database:3306)
  /^([^\s/@:]+:)([^\s/@]+)(?=@\w*\()/g,
  // host=x password=y
  /((?:^|[\s;&?,])(?:password|passwd|pwd|pass)=)([^\s;&,'"]+|"[^"]+"|'[^']+')/gi,
];

/** Changes the passwords in a text that also has other things in it, such as an address. */
export const replacePasswords = (
  text: string,
  replace: (password: string) => string,
): string =>
  passwordPlaces.reduce(
    (result, place) =>
      result.replace(
        place,
        (_, before: string, password: string) => before + replace(password),
      ),
    text,
  );

export function hasPassword(text: string): boolean {
  let isFound = false;
  replacePasswords(text, (password) => {
    isFound = true;
    return password;
  });
  return isFound;
}

/**
 * The settings whose value would be readable in Git and wasn't before, by name. A value that is a name
 * of something stored outside of Git is fine.
 */
export function findExposed(files: File[], before: File[]): string[] {
  const old = new Set(valuesOf(before).map((one) => JSON.stringify(one)));
  const names = valuesOf(files)
    .filter((one) => !old.has(JSON.stringify(one)))
    .filter(({ name, value }) => {
      const plain = plainPartOf(value);
      return isSecret(name, plain) || hasPassword(plain);
    })
    .map(({ name }) => name);
  return [...new Set(names)];
}

/** What the file itself says of a value. In `${NAME:-value}`, that is what stands in for a missing one. */
function plainPartOf(value: string): string {
  return value.replaceAll("$$", "").replace(nameBehindDollar, (whole) => {
    const instead = /^\$\{\w+:?[-+](.*)\}$/s.exec(whole)?.[1];
    return instead ? plainPartOf(instead) : "";
  });
}

/** Without the service, because a value that moves to another one was readable before. */
function valuesOf(files: File[]) {
  return files.flatMap(({ text }) => {
    return Object.values(servicesIn(text)).flatMap((data) => {
      const { environment } = asData(data);
      return (
        Array.isArray(environment)
          ? environment.map((entry) => {
              const [name = "", ...rest] = String(entry).split("=");
              return [name, rest.join("=")] as const;
            })
          : Object.entries(asData(environment))
      ).map(([name, value]) => ({ name, value: String(value ?? "") }));
    });
  });
}
