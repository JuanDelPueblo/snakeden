import { posix } from "node:path";
import { isMap, isScalar, type YAMLMap } from "yaml";
import {
  isDevice,
  isSystem,
  itemsOf,
  type Parts,
  partsOf,
  plainName,
  textOf,
} from "./compose-parts.ts";
import type { Change, Question } from "./shared.ts";
import { textNode } from "./yaml-text.ts";

type Tools = {
  /** The names of the pools of the machine. */
  pools: string[];
  ask: (question: Question) => void;
  /** An id for a question that means nothing else in the file. */
  freeId: (name: string) => string;
  wrong: (text: string) => void;
  change: (change: Change) => void;
};

/** What services mount. Two mounts with the same key share it. */
type Thing = {
  /** A path, so that one inside of another can be told. */
  key: string;
  /** As people find it in the file. */
  shown: string;
  /** "data": SnakeDen makes it for the app. "machine": only whoever has the file knows where it is. */
  home: "data" | "machine";
  isVolume: boolean;
  mounts: Mounted[];
};
type Mounted = {
  target: string;
  isReadOnly: boolean;
  options: string[];
  /** Puts another source in its place. `end` is what comes behind the target. */
  set: (source: string, end: string) => void;
};

/** These hold what comes with a project, and nothing that an app writes. */
const forProject = /\/(docker-entrypoint-initdb\.d|provisioning|conf\.d)$/;
/** What a program writes itself, as one file. */
const isWritten = /\.(db3?|sqlite3?|sdb|log|lock|pid)$|(^|\/)acme\.json$/i;
const isKey =
  /\.(key|p12|pfx|jks|keystore)$|(^|\/)id_(rsa|dsa|ecdsa|ed25519)$/i;

/**
 * Finds a place for everything that the services of a pasted file mount: a folder in the data of the
 * app, a file next to the Compose file, or a question.
 */
export class Mounts {
  /** The question that has the content of each file, by its path next to the Compose file. */
  readonly files: Record<string, string> = {};
  private readonly names = new Set<string>();

  constructor(private readonly tools: Tools) {}

  /** A new folder in the data of the app. */
  ownFolder(wanted: string): string {
    return `\${APP_DATA}/${this.freeName(wanted)}`;
  }

  take(
    services: { name: string; service: YAMLMap }[],
    declared: Map<string, unknown>,
  ): void {
    const things = new Map<string, Thing>();
    for (const { name, service } of services) {
      const volumes = service.get("volumes", true) as unknown;
      for (const [i, entry] of itemsOf(volumes).entries()) {
        const parts = partsOf(entry);
        if (!parts) continue;
        const thing = this.locate(name, parts, declared);
        const options = parts.options.filter((one) => one !== "nocopy");
        const set = (source: string, end: string) => {
          const node = textNode(`${source}:${parts.target}${end}`);
          if (isScalar(entry)) node.comment = entry.comment;
          (volumes as { items: unknown[] }).items[i] = node;
        };
        const end = options.length > 0 ? `:${options.join(",")}` : "";
        if (!thing) continue;
        if (typeof thing === "string") {
          set(thing, end);
          continue;
        }
        const known = things.get(thing.key) ?? { ...thing, mounts: [] };
        things.set(thing.key, known);
        known.mounts.push({
          ...{ target: parts.target, options, set },
          isReadOnly: options.includes("ro"),
        });
      }
    }
    if (!this.refuseNested([...things.values()])) return;
    const moved = [...things.values()].flatMap((thing) =>
      this.place(thing) ? [thing.shown] : [],
    );
    if (moved.length === 0) return;
    const { pools, change } = this.tools;
    change({
      what: `The app has its own ${moved.length === 1 ? "folder" : "folders"} for data: ${[...this.names].join(", ")}.`,
      why: `SnakeDen makes a copy before each update, and backups have it too. For large files, write a folder on a pool into the file, such as /mnt/${pools[0] ?? "tank"}/photos.`,
    });
  }

  /** Undefined when it stays as it is, and a text when only its path is written in a better way. */
  private locate(
    service: string,
    { type, source = "", target, subpath }: Parts,
    declared: Map<string, unknown>,
  ): Omit<Thing, "mounts"> | string | undefined {
    const inside = subpath ? `/${posix.normalize(subpath)}` : "";
    if (type === "volume") {
      const volume = declared.get(source);
      const options = isMap(volume)
        ? (volume.get("driver_opts", true) as unknown)
        : undefined;
      if (!isMap(options)) {
        const key = source ? `${source}${inside}` : `${service} ${target}`;
        return {
          ...{ key: `volume:${key}`, shown: source ? key : target },
          ...{ home: "data", isVolume: true },
        };
      }
      const device = textOf(options.get("device", true));
      if (!device?.startsWith("/")) {
        this.tools.wrong(
          `Docker would get "${source}" from somewhere else in the network. Write a folder of the machine in its place, such as /mnt/tank/files.`,
        );
        return undefined;
      }
      return this.locatePath(device + inside);
    }
    return this.locatePath(source);
  }

  private locatePath(
    source: string,
  ): Omit<Thing, "mounts"> | string | undefined {
    const shown = source.replace(/\{\{(\w+)\}\}/g, "${$1}");
    const onMachine = (key: string) => ({
      ...{ key, shown, home: "machine" as const, isVolume: false },
    });
    if (source === "" || /\{\{|^~|\$/.test(source)) return onMachine(source);
    const path = posix.normalize(source).replace(/(.)\/$/, "$1");
    if (path.startsWith("/")) {
      const { pools } = this.tools;
      const isKept =
        isDevice(path) ||
        // One in /etc with an ending is a file that another machine has.
        (isSystem(path) && !/^\/etc\/.*\.[a-z]+$/.test(path)) ||
        pools.some((pool) => path.startsWith(`/mnt/${pool}/`));
      if (!isKept) return onMachine(path);
      return path === source ? undefined : path;
    }
    if (path === "..") return onMachine(path);
    if (path.startsWith("../")) return onMachine(path);
    if (path === ".") {
      this.tools.wrong(
        "The file mounts the folder that it is in itself. The content of that folder comes with the project and isn't here. Mount only a folder in which the app keeps something, such as ./data.",
      );
      return undefined;
    }
    return {
      ...{ key: `./${path}`, shown: `./${path}` },
      ...{ home: "data", isVolume: false },
    };
  }

  /** Two folders of their own would no longer have the same files in them. */
  private refuseNested(things: Thing[]): boolean {
    for (const inner of things) {
      const outer = things.find(({ key }) => inner.key.startsWith(`${key}/`));
      if (!outer) continue;
      this.tools.wrong(
        `The file mounts ${outer.shown}, and also ${inner.shown}, which is inside of it. Whoever breaks into the app could use that to reach other folders of the machine. Change the file so that the two are next to each other.`,
      );
      return false;
    }
    return true;
  }

  /** True when it has a folder in the data of the app now. */
  private place(thing: Thing): boolean {
    const { shown, home, isVolume, mounts } = thing;
    const { wrong } = this.tools;
    const looks = isVolume
      ? "folder"
      : guess(
          shown,
          mounts.map(({ target }) => target),
        );
    const targets = mounts.map(({ target }) => target);
    if (looks !== "folder") {
      if (isWritten.test(shown)) {
        wrong(
          `The app writes to the file ${shown} itself, and a new version could lose it. Mount the folder in which the app keeps it instead, such as ./data.`,
        );
      } else if (isKey.test(shown)) {
        wrong(
          `${shown} is a key, and everybody who can open the repository could read it there. Take the line out of the file. After the install, add the key to the folder "secrets" of the app, encrypted.`,
        );
      } else this.askForFile(thing, looks);
      return false;
    }
    const isFromProject =
      home === "data" &&
      !isVolume &&
      (mounts.every(({ isReadOnly }) => isReadOnly) ||
        targets.some((target) => forProject.test(target)));
    if (isFromProject) {
      wrong(
        `The content of ${shown} comes with the project, because the app only reads it, and those files aren't here. Put the folder on a pool of the machine and write its path into the file, such as /mnt/${this.tools.pools[0] ?? "tank"}/${posix.basename(shown)}. Or take the line out, if the app works without it.`,
      );
      return false;
    }
    const source =
      home === "data"
        ? this.ownFolder(shown.replace(/^\.\//, "").replaceAll("/", "-"))
        : this.askForFolder(shown, targets[0]!);
    for (const { set, options } of mounts) {
      set(source, options.length > 0 ? `:${options.join(",")}` : "");
    }
    return home === "data";
  }

  /** Answers with what stands for the folder in the file. */
  private askForFolder(shown: string, target: string): string {
    const id = this.tools.freeId("folder_1");
    this.tools.ask({
      ...{ id, kind: "folder", label: `Folder for ${target}` },
      hint: `The file says ${shown || "nothing"}.`,
      ...(shown.startsWith("/mnt/") && { default: shown }),
      example: plainName(posix.basename(target)),
    });
    return `{{${id}}}`;
  }

  /** The app gets the file next to the Compose file, or a folder when the person says that it's one. */
  private askForFile(
    { shown, mounts }: Thing,
    looks: "file" | "file?" | "folder?",
  ): void {
    const { ask, freeId } = this.tools;
    const base = posix.basename(shown);
    const id = freeId("file_1");
    const name = this.freeName(base);
    this.names.delete(name);
    this.files[`files/${name}`] = id;
    ask({
      ...{ id, kind: "file", label: `Content of ${base}` },
      hint: "The app reads this file. Git gets it as it is, so leave out passwords.",
      ...(looks !== "file" && { orFolder: name }),
      ...(looks === "folder?" && { default: "folder" }),
    });
    for (const { set } of mounts) set(`{{${id}}}`, `{{${id}_end}}`);
  }

  private freeName(wanted: string): string {
    const start = plainName(wanted);
    let name = start;
    const taken = () => [
      ...this.names,
      ...Object.keys(this.files).map((path) => path.slice("files/".length)),
    ];
    for (let i = 2; taken().includes(name); i++) name = `${i}-${start}`;
    this.names.add(name);
    return name;
  }
}

const ending = /\.[a-z][a-z0-9]{0,9}$/i;
/** Without an ending, but still a file in most projects. */
const plainFile = /^\.\w|file$|rc$|^[A-Z][A-Z_]+$|^(hosts|passwd|crontab)$/;

/** Whether a mount is one file or a folder, as far as the names tell. */
function guess(
  source: string,
  targets: string[],
): "file" | "file?" | "folder?" | "folder" {
  const isFolder = (path: string) => /\/$|\.d$/.test(path);
  if (isFolder(source) || targets.some(isFolder)) return "folder";
  const hasEnding = (path: string) => ending.test(posix.basename(path));
  const [own, inApp] = [hasEnding(source), targets.some(hasEnding)];
  if (own && inApp) return "file";
  const name = posix.basename(source);
  const isSame = targets.some((target) => posix.basename(target) === name);
  if (isSame && plainFile.test(name)) return "file?";
  if (own || inApp) return own && isText.test(name) ? "file?" : "folder?";
  return "folder";
}
const isText =
  /\.(ya?ml|json|toml|ini|conf|cfg|cnf|env|xml|txt|properties|sh|sql|js|py|php|html|css|crt|pem)$/i;
