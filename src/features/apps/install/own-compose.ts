import {
  type Document,
  isAlias,
  isMap,
  isScalar,
  isSeq,
  LineCounter,
  type Node,
  parseDocument,
  Scalar,
  visit,
  type YAMLMap,
} from "yaml";
import { findMistakes } from "../compose-check.ts";
import { cleanPath, isBelow } from "./folders.ts";
import type { AnswerMistake } from "./shared.ts";
import { expose } from "./template.ts";

export type OwnCompose = {
  compose: string;
  /** Made inside the folder of the app. */
  folders: string[];
  owner?: string;
  notes: string[];
};

type Data = Record<string, unknown>;
export const asData = (value: unknown): Data =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Data)
    : {};
const asList = (value: unknown): unknown[] =>
  Array.isArray(value) ? value : [];

/** Every value stays the characters that the file has, so writing it back changes nothing else. */
const read = (text: string, lineCounter?: LineCounter) =>
  parseDocument(text, {
    schema: "failsafe",
    customTags: ["null"],
    lineCounter,
  });

/** A Compose file with every value as text. */
const dataIn = (compose: string): Data =>
  asData(parseDocument(compose, { schema: "failsafe", merge: true }).toJS());

export const servicesIn = (compose: string): [string, Data][] =>
  Object.entries(asData(dataIn(compose).services)).map(([name, service]) => [
    name,
    asData(service),
  ]);

/** Compose also takes the other spellings of YAML. */
const isTrue = (value: unknown): boolean =>
  /^(true|yes|on|y|1)$/i.test(String(value));

/** The folder of the machine that hides behind the name of a place. */
function deviceOf(options: unknown): string | undefined {
  const { device, o } = asData(options);
  const isFolder = /(^|,)r?bind(,|$)/.test(String(o)) && device !== undefined;
  return isFolder ? String(device) : undefined;
}

/** What needs a second file next to this one, which nothing would bring to Git. */
const needFiles = ["build", "env_file", "extends", "label_file"];

/**
 * Puts everything that an app of one's own writes below `dataPath`: relative folders, and places that
 * Docker would manage itself.
 */
export function takeOwnCompose(
  text: string,
  dataPath: string,
): OwnCompose | { mistakes: AnswerMistake[] } {
  if (text.trim() === "") {
    return { mistakes: [{ field: "compose", text: "Paste a Compose file." }] };
  }
  const found = findMistakes([{ file: "", text }], []);
  if (found.length > 0) {
    return {
      mistakes: found.map(({ line, text: sentence }) => ({
        field: "compose",
        line,
        text: sentence,
      })),
    };
  }

  const hasAlias = findAlias(read(text));
  // A folder that two services borrow from the same lines would be changed twice.
  const [first = ""] = servicesIn(text)[0] ?? [];
  const plain = hasAlias ? expose(text, first, { labels: {} }) : text;
  const lines = new LineCounter();
  const document = read(plain, lines);
  const mistakes: AnswerMistake[] = [];
  const report = (node: unknown, sentence: string) => {
    const start = (node as Node | null | undefined)?.range?.[0];
    mistakes.push({
      field: "compose",
      ...(!hasAlias &&
        start !== undefined && { line: lines.linePos(start).line }),
      text: sentence,
    });
  };

  const root = document.contents as unknown as YAMLMap;
  const services = root.get("services", true) as unknown as YAMLMap;
  const folders = new Folders();
  const users = new Set<string | undefined>();
  const declared = root.get("volumes", true) as unknown;
  const places = dataIn(plain).volumes;
  const outside: string[] = [];
  checkFiles(root, report);

  for (const { key, value: service } of services.items) {
    if (!isMap(service)) continue;
    const name = String(isScalar(key) ? key.value : key);
    for (const wanted of needFiles) {
      const node = service.get(wanted, true) as unknown;
      if (node === undefined) continue;
      report(
        node,
        wanted === "build"
          ? `The service ${name} has to be built first. Name a finished image instead.`
          : `"${wanted}" names another file, and only this one gets into Git.`,
      );
    }
    const volumes = service.get("volumes", true) as unknown;
    if (!isSeq(volumes)) continue;
    let usesData = false;
    for (const [index, entry] of volumes.items.entries()) {
      const parts = partsOf(entry);
      if (!parts) continue;
      const folder = folderFor(parts, declared, (sentence) =>
        report(entry, sentence),
      );
      if (folder === "outside") {
        const options = asData(asData(places)[parts.source!]).driver_opts;
        const device = deviceOf(options);
        // A folder of the machine is named with its path, among those that stay where they are.
        if (device === undefined) outside.push(parts.source!);
        else if (!device.startsWith("/") || device.includes("$")) {
          report(
            entry,
            `Write the full path of the folder of "${parts.source!}".`,
          );
        }
      }
      if (!folder || folder === "outside") continue;
      usesData = true;
      const path = `${dataPath}/${folders.add(folder)}`.replaceAll("$", "$$$$");
      if (isMap(entry)) {
        entry.set("type", "bind");
        entry.set("source", path);
        entry.delete("volume");
      } else {
        const node = new Scalar([path, parts.target, ...parts.rest].join(":"));
        node.comment = (entry as Scalar).comment;
        volumes.items[index] = node;
      }
    }
    if (usesData) {
      const user = service.get("user") as unknown;
      users.add(user === undefined ? undefined : String(user));
    }
  }
  if (mistakes.length > 0) return { mistakes };

  dropUnused(root, services);
  const [user] = users;
  const owner =
    users.size === 1 && user !== undefined
      ? /^(\d+)(?::(\d+))?$/.exec(user)
      : null;
  return {
    compose:
      folders.names.length > 0 || hasAlias
        ? document.toString({ lineWidth: 0, flowCollectionPadding: false })
        : text,
    folders: folders.names,
    ...(owner && { owner: `${owner[1]}:${owner[2] ?? owner[1]}` }),
    notes: [
      ...(folders.names.length > 0
        ? [
            folders.names.length === 1
              ? `The app starts with an empty folder: ${dataPath}/${folders.names[0]}.`
              : `The app starts with empty folders in ${dataPath}: ${folders.names.join(", ")}.`,
          ]
        : []),
      ...[...new Set(outside)].map(
        (name) =>
          `Docker keeps "${name}" in a place of its own, so it isn't part of the app's data.`,
      ),
    ],
  };
}

function findAlias(document: Document): boolean {
  let found = false;
  visit(document, {
    Alias() {
      found = true;
      return visit.BREAK;
    },
  });
  return found;
}

/** Gives each place of a Compose file a folder with a plain name. */
class Folders {
  private readonly known = new Map<string, string>();

  get names(): string[] {
    return [...this.known.values()];
  }

  add({ key, name }: { key: string; name: string }): string {
    const known = this.known.get(key);
    if (known) return known;
    let folder = name;
    for (let count = 2; this.names.includes(folder); count++) {
      folder = `${name}-${count}`;
    }
    this.known.set(key, folder);
    return folder;
  }
}

type Parts = {
  type: "volume" | "bind";
  source?: string;
  target: string;
  /** What stands behind the target, such as "ro". */
  rest: string[];
};

/** Undefined for what isn't a folder on a disk. */
function partsOf(entry: unknown): Parts | undefined {
  if (isScalar(entry)) {
    const pieces = String(entry.value).split(":");
    if (pieces.length === 1) {
      return { type: "volume", target: pieces[0]!, rest: [] };
    }
    const [source = "", target = "", ...rest] = pieces;
    return {
      type: /^[./~$]/.test(source) ? "bind" : "volume",
      source,
      target,
      rest,
    };
  }
  if (!isMap(entry) || isAlias(entry)) return undefined;
  const type = String(entry.get("type"));
  if (type !== "volume" && type !== "bind") return undefined;
  const source = entry.get("source") ?? entry.get("src");
  return {
    type,
    source: source === undefined ? undefined : String(source),
    target: String(entry.get("target") ?? entry.get("dst") ?? ""),
    rest: [],
  };
}

/** Undefined when it is a folder of the machine or when it can't be told, which is reported. */
function folderFor(
  { type, source, target }: Parts,
  declared: unknown,
  report: (text: string) => void,
): { key: string; name: string } | "outside" | undefined {
  if (source?.includes("$")) {
    report("Write the folder itself here, not a name that stands for it.");
    return undefined;
  }
  if (type === "volume") {
    // Docker gives one without a name to each part for itself.
    if (!source) {
      return { key: `${crypto.randomUUID()}`, name: plainName(target) };
    }
    if (isManagedOutside(declared, source)) return "outside";
    return { key: source, name: plainName(source) };
  }
  if (!source || source.startsWith("/")) return undefined;
  const steps = source.split("/").filter((step) => step !== "" && step !== ".");
  if (!source.startsWith(".") || steps.includes("..") || steps.length === 0) {
    report(
      "This folder isn't inside the app's own folder. Write its full path.",
    );
    return undefined;
  }
  const extension = /\.[a-z0-9]{1,5}$/i;
  const isFile =
    extension.test(source) &&
    extension.exec(source)?.[0] === extension.exec(target)?.[0];
  if (isFile) {
    report(
      `The file ${source} isn't on the machine yet. Put it there first and write its full path.`,
    );
    return undefined;
  }
  return {
    key: `./${steps.join("/")}`,
    name: steps.map(plainName).join("/"),
  };
}

function plainName(text: string): string {
  const name = text
    .replace(/[^\w-]+/g, "-")
    .replace(/^[^a-z0-9]+/i, "")
    .replace(/-+$/, "");
  return name || "data";
}

/** Someone made it before, or its options lead to another place such as a share in the network. */
function isManagedOutside(declared: unknown, name: string): boolean {
  const entry = isMap(declared)
    ? (declared.get(name, true) as unknown)
    : undefined;
  if (!isMap(entry)) return false;
  const external = entry.get("external") as unknown;
  const driver = entry.get("driver") as unknown;
  return (
    isMap(external) ||
    isTrue(external) ||
    entry.has("driver_opts") ||
    (driver !== undefined && driver !== "local")
  );
}

function checkFiles(
  root: YAMLMap,
  report: (node: unknown, text: string) => void,
) {
  const include = root.get("include", true) as unknown;
  if (include !== undefined) {
    report(
      include,
      `"include" names another file, and only this one gets into Git.`,
    );
  }
  for (const kind of ["configs", "secrets"]) {
    const list = root.get(kind, true) as unknown;
    if (!isMap(list)) continue;
    for (const { value } of list.items) {
      const file = isMap(value) ? value.get("file", true) : undefined;
      if (isScalar(file) && !String(file.value).startsWith("/")) {
        report(
          file,
          `The file ${String(file.value)} isn't on the machine yet. Put it there first and write its full path.`,
        );
      }
    }
  }
}

/** The list at the end of the file still names the places that have become folders. */
function dropUnused(root: YAMLMap, services: YAMLMap) {
  const declared = root.get("volumes", true) as unknown;
  if (!isMap(declared)) return;
  const used = new Set(
    services.items.flatMap(({ value }) => {
      const volumes = isMap(value)
        ? (value.get("volumes", true) as unknown)
        : undefined;
      return isSeq(volumes)
        ? volumes.items.map((entry) => partsOf(entry)?.source)
        : [];
    }),
  );
  declared.items = declared.items.filter(({ key }) =>
    used.has(String(isScalar(key) ? key.value : key)),
  );
  if (declared.items.length === 0) root.delete("volumes");
}

/** What a person should know about a file before it runs. */
export function warningsFor(compose: string, dataPath?: string): string[] {
  const notes = new Set<string>();
  const stays = new Set<string>();
  const file = dataIn(compose);
  const hostNetworks = Object.entries(asData(file.networks)).flatMap(
    ([key, network]) => {
      const { name, external } = asData(network);
      const real = name ?? asData(external).name ?? key;
      return external !== undefined && real === "host" ? [key] : [];
    },
  );
  for (const [name, service] of servicesIn(compose)) {
    const hooks = [
      ...asList(service.post_start),
      ...asList(service.pre_stop),
    ].map(asData);
    if ([service, ...hooks].some(({ privileged }) => isTrue(privileged))) {
      notes.add(`${name} gets full control of the machine.`);
    }
    if (isTrue(service.use_api_socket)) {
      notes.add(`${name} can control every app on the machine.`);
    }
    if (service.provider !== undefined) {
      notes.add(
        `${name} starts another program on the machine, which can do anything there.`,
      );
    }
    const networks = Array.isArray(service.networks)
      ? service.networks.map(String)
      : Object.keys(asData(service.networks));
    if (
      service.network_mode === "host" ||
      networks.some((one) => hostNetworks.includes(one))
    ) {
      notes.add(
        `${name} uses the network of the machine directly, so it can reach everything that the machine can.`,
      );
    }
    const sharesWithMachine = [
      "pid",
      "ipc",
      "uts",
      "userns_mode",
      "cgroup",
    ].some((key) => service[key] === "host");
    const isLoosened = asList(service.security_opt).some(
      // This one takes rights away.
      (option) => !/^no-new-privileges([:=]true)?$/i.test(String(option)),
    );
    if (
      sharesWithMachine ||
      isLoosened ||
      asList(service.cap_add).length > 0 ||
      asList(service.device_cgroup_rules).length > 0
    ) {
      notes.add(`${name} gets more rights on the machine than most apps need.`);
    }
    for (const entry of asList(service.devices)) {
      const device =
        typeof entry === "string"
          ? entry.split(":")[0]!
          : String(asData(entry).source ?? "");
      notes.add(`${name} uses ${device} of the machine directly.`);
    }
    for (const entry of asList(service.volumes)) {
      const data = asData(entry);
      const named =
        typeof entry === "string"
          ? entry.split(":")[0]!
          : String(data.source ?? data.src ?? "");
      const source =
        deviceOf(asData(asData(file.volumes)[named]).driver_opts) ?? named;
      if (!source.startsWith("/")) continue;
      const path = cleanPath(source.replaceAll("$$", "$"));
      // Whoever has one of these folders has the way to Docker that is in it.
      if (
        /\/(docker|podman)\.sock$/.test(path) ||
        ["/", "/run", "/var", "/var/run"].includes(path)
      ) {
        notes.add(`${name} can control every app on the machine.`);
      } else if (/^\/etc\/(localtime|timezone)$/.test(path)) {
        continue;
      } else if (
        /^\/(bin|boot|dev|etc|lib\w*|proc|root|run|sbin|sys|usr|var\/(lib\/docker|run))(\/|$)/.test(
          path,
        )
      ) {
        notes.add(`${name} uses ${path}, which belongs to the system.`);
      } else if (!dataPath || !isBelow(path, dataPath)) stays.add(path);
    }
  }
  return [
    ...notes,
    ...[...stays].map(
      (path) => `${path} stays where it is and isn't part of the app's data.`,
    ),
  ];
}
