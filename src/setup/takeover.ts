import {
  copyFile,
  exists,
  mkdir,
  mkdtemp,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import {
  type Document,
  isMap,
  isPair,
  isScalar,
  isSeq,
  parseDocument,
  type Scalar,
  visit,
} from "yaml";
import { Problem } from "../core/drivers.ts";
import { newBackupFolder } from "./backup.ts";
import {
  appliedFile,
  type Container,
  containersOf,
  environmentOf,
  fetchFile,
  labels,
  markApplied,
  nameOf,
  output,
  resolved,
  updateMarker,
  type Resolved,
  serviceOf,
  valuesFile,
  variables,
} from "./compose.ts";
import {
  isMain,
  mainContainer,
  readInside,
  traefikSettings,
} from "./existing.ts";
import { readRepoFile, repoStep } from "./repo.ts";
import type { Existing, Host, NewAnswers, Part, Setup, Step } from "./types.ts";

export type Target = {
  host: Host;
  /** /etc/snakeden */
  folder: string;
  /** Where the Compose file will be, in the copy of the config repo. */
  path: string;
};

export type Takeover =
  | { why: string }
  | {
      /** The Compose file for the config repo. */
      content: string;
      /** The project's values for `${NAME}`. They can be secret, so they don't belong in the repo. */
      values?: string;
    };

const title: Record<Part, string> = { traefik: "Traefik", komodo: "Komodo" };

/** Moves a part that's there into the config repo. No container notices. */
export function takeOverStep(
  setup: Setup<NewAnswers>,
  existing: Existing,
  file: string,
): Step {
  const { host, folder } = setup;
  const { part } = existing;
  const name = title[part];
  const target = { host, folder, path: join(folder, "repo", file) };

  async function check() {
    const there = await readRepoFile(setup, file);
    const takeover = await checkTakeover(existing, target, there);
    if (!("why" in takeover)) return { there, takeover };
    throw new Problem(
      `Setup can't move ${name} into the config repo: ${takeover.why} To use ${name} as it is, set SNAKEDEN_TAKE_OVER=no.`,
    );
  }

  return {
    id: `take-over-${part}`,
    title: `Move ${name} into the config repo`,
    needed: async () => {
      const { there } = await check();
      if (there === undefined) {
        return [
          `Back up ${name} and copy its Compose file to ${file}. Its containers keep running.`,
        ];
      }
      return (await exists(appliedFile(folder, part)))
        ? []
        : [`Back up ${name} and use ${file}, which is there already`];
    },
    apply: async () => {
      const { takeover } = await check();
      await backupBeforeTakeover(existing, target);
      if (takeover.values !== undefined) {
        const values = valuesFile(folder, part);
        await mkdir(dirname(values), { recursive: true, mode: 0o700 });
        await writeFile(values, takeover.values, { mode: 0o600 });
      }
      await repoStep(
        setup,
        async () => ({ [file]: takeover.content }),
        `Take over ${name}`,
      ).apply();
      // Another file can have been in the repo already. This one has to fit too.
      await check();
      await markApplied(folder, part, target.path);
    },
  };
}

/**
 * Says why a part can't move into the config repo, or what to write there. It changes nothing.
 * `there` is the file that the config repo has already. It stays, but it must mean the same.
 */
export async function checkTakeover(
  existing: Existing,
  { host, folder, path }: Target,
  there?: string,
): Promise<Takeover> {
  const { part, project, files, workingFolder } = existing;
  if (await exists(updateMarker(folder, part))) {
    return {
      why: `an update of it was interrupted. Finish that first with: sudo sh setup.sh update ${part}.`,
    };
  }
  if (!project || files.length === 0 || !workingFolder) {
    return {
      why: `Docker Compose didn't start the container ${existing.services[0]?.container}, so there's no Compose file.`,
    };
  }
  if (files.length > 1) {
    return {
      why: `it was started with several Compose files: ${files.join(", ")}. Put everything into one file and start it with that.`,
    };
  }
  const [file] = files as [string];
  const containers = await containersOf(host, project);
  // Each would get a copy of the file, and an update of one would bring the old version of the other.
  if (
    (["traefik", "komodo"] as const).every((name) =>
      containers.some((container) => isMain(name, container)),
    )
  ) {
    return {
      why: "Traefik and Komodo are in the same Compose project. Give each of them its own.",
    };
  }
  const main = await mainContainer(existing, host);
  if (!(await fetchFile(host, main.Image, file))) {
    return { why: `its Compose file ${file} isn't on this machine.` };
  }
  const named = (main.Config.Labels?.[labels.environmentFile] ?? "")
    .split(",")
    .filter(Boolean);
  const usual = join(workingFolder, ".env");
  if (named.length === 0 && (await fetchFile(host, main.Image, usual))) {
    named.push(usual);
  }
  for (const name of named) {
    if (!(await fetchFile(host, main.Image, name))) {
      return { why: `its file ${name} isn't on this machine.` };
    }
  }

  const source = await Bun.file(file).text();
  const rewritten = rewrite(source, project, workingFolder);
  if ("why" in rewritten) return rewritten;
  const content = there ?? rewritten.content;
  const secret = findSecret(content);
  if (secret) {
    return {
      why: `${secret} is written in its Compose file, and secrets don't belong in the config repo. Move it to a file and name that file under env_file.`,
    };
  }

  const temporary = await temporaryFolder(folder);
  try {
    const newFile = join(temporary, "compose.yaml");
    await writeFile(newFile, content, { mode: 0o600 });
    let old: Resolved;
    let next: Resolved;
    try {
      old = await resolved(host, {
        file,
        directory: workingFolder,
        project,
        environmentFiles: named,
      });
      next = await resolved(host, {
        file: newFile,
        directory: dirname(path),
        environmentFiles: named,
      });
    } catch (error) {
      if (!(error instanceof Problem)) throw error;
      return { why: error.message };
    }
    const different = Object.keys({ ...old, ...next }).find(
      (key) =>
        !Bun.deepEquals(
          old[key as keyof Resolved],
          next[key as keyof Resolved],
        ),
    );
    if (different) {
      return {
        why: there
          ? `the config repo has another Compose file for it already, and the ${different} in it differ.`
          : `the ${different} in its Compose file mean something else in another folder. Use full paths in ${file}.`,
      };
    }
    const why = await differsFromContainers(host, next, containers);
    if (why) {
      return {
        why: `${why} Start it again with ${file}, so that both are the same.`,
      };
    }
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }

  const values = await Promise.all(named.map((name) => Bun.file(name).text()));
  return { content, ...(values.length > 0 && { values: values.join("\n") }) };
}

async function temporaryFolder(folder: string): Promise<string> {
  await mkdir(folder, { recursive: true });
  // It isn't in the folder for temporary files, because it holds the paths of secrets.
  return mkdtemp(join(folder, ".take-over-"));
}

/** The same file for another folder: with the name of the project and full paths. */
export function rewrite(
  source: string,
  project: string,
  workingFolder: string,
): { content: string } | { why: string } {
  const document = parseDocument(source);
  if (document.errors.length > 0 || !isMap(document.contents)) {
    return { why: "its Compose file has a mistake in it." };
  }
  const unsupported = findUnsupported(document);
  if (unsupported) return { why: unsupported };

  // Only these places change. Written anew, the file would lose its layout.
  const edits: { from: number; to: number; text: string }[] = [];
  const replace = ({ range, type }: Scalar, value: string) => {
    if (!range) return;
    const isPlain = type === "PLAIN" && /^[\w./:@+-]+$/.test(value);
    const text = isPlain ? value : JSON.stringify(value);
    edits.push({ from: range[0], to: range[1], text });
  };
  const absolute = (node: unknown) => {
    if (!isScalar(node) || typeof node.value !== "string") return;
    // A variable at the start can hold a full path. If it doesn't, the comparison notices.
    if (/^([/$~]|$)/.test(node.value)) return;
    replace(node, resolve(workingFolder, node.value));
  };
  visit(document, {
    Pair(_, { key, value }, ancestors) {
      const name = isScalar(key) ? key.value : undefined;
      if (name === "env_file" || name === "label_file") {
        const entries = isSeq(value) ? value.items : [value];
        for (const entry of entries) {
          absolute(isMap(entry) ? entry.get("path", true) : entry);
        }
      }
      if (name === "volumes" && isSeq(value)) {
        for (const entry of value.items) {
          if (isMap(entry) && entry.get("type") === "bind") {
            absolute(entry.get("source", true));
          } else if (isScalar(entry) && typeof entry.value === "string") {
            const [from = "", ...rest] = entry.value.split(":");
            if (!from.startsWith(".") || rest.length === 0) continue;
            replace(entry, [resolve(workingFolder, from), ...rest].join(":"));
          }
        }
      }
      const section = ancestors.filter(isPair)[0]?.key;
      if (
        name === "file" &&
        isScalar(section) &&
        ["configs", "secrets"].includes(String(section.value))
      ) {
        absolute(value);
      }
    },
  });

  const name = document.get("name", true);
  if (isScalar(name)) {
    replace(name, project);
  } else {
    const [from] = document.contents.range!;
    edits.push({ from, to: from, text: `name: ${JSON.stringify(project)}\n` });
  }
  const content = edits
    .sort((a, b) => b.from - a.from)
    .reduce(
      (text, edit) =>
        text.slice(0, edit.from) + edit.text + text.slice(edit.to),
      source,
    );
  return { content };
}

function findUnsupported(document: Document): string | undefined {
  if (document.has("include")) {
    return "its Compose file includes other files. Put everything into one file.";
  }
  let found: string | undefined;
  const services = document.get("services");
  if (!isMap(services)) return "its Compose file has no services.";
  visit(services, {
    Pair(_, { key }, ancestors) {
      if (!isScalar(key)) return;
      // Only the settings of a service itself: services > name > setting.
      if (ancestors.filter(isPair).length !== 1) return;
      if (key.value === "build") {
        found = "its Compose file builds an image. Use a finished one instead.";
      }
      if (key.value === "extends") {
        found =
          "its Compose file extends another service. Put everything into one service.";
      }
      return found ? visit.BREAK : undefined;
    },
  });
  return found;
}

const secretName =
  /(PASS(WORD|WD|PHRASE|KEY)?S?$|PASSWORD|PASSWD|PASSKEY|SECRET|TOKEN|API_?KEY|CREDENTIAL|(^|[^A-Z])(KEY|PWD)S?$|(BASIC|DIGEST)AUTH\.USERS$|AUTHORIZATION$)/;
/** These names say where a secret is, or that it isn't one. */
const harmlessName = /(_FILE|_PATH|PUBLIC_?KEYS?|_TTL|_EXPIRY)$/;

/** The name of the first secret whose value is written in the file, also in a comment. */
export function findSecret(content: string): string | undefined {
  let found: string | undefined;
  const check = (name: unknown, value: unknown) => {
    if (!found && isSecret(String(name), value)) found = String(name);
  };
  const checkText = (text: string) => {
    const flag = /^-{0,2}([\w.[\]-]+)=(.*)$/s.exec(text);
    if (flag) check(flag[1], flag[2]);
    if (!found && /:\/\/[^\s/:@]*:(?!\$\{)[^\s/@]+@/.test(text)) {
      found = "A password in an address";
    }
  };
  /** A command, such as mongosh -u admin --password VALUE. */
  const checkWords = (words: string[]) => {
    const hasUser = words.some((word) => /^(-u|--user(name)?)$/.test(word));
    for (const [index, word] of words.entries()) {
      const next = words[index + 1];
      if (next === undefined || next.startsWith("-")) continue;
      if (word === "-p" && hasUser) check("password", next);
      else if (/^--?[\w.-]+$/.test(word)) check(word, next);
    }
  };
  visit(parseDocument(content), {
    Seq(_, { items }) {
      checkWords(
        items.map((item) => (isScalar(item) ? String(item.value) : "")),
      );
    },
    Pair(_, { key, value }) {
      if (isScalar(key) && isScalar(value)) check(key.value, value.value);
    },
    Scalar(position, node) {
      if (position === "key" || typeof node.value !== "string") return;
      checkText(node.value);
      // A command can be one long line.
      const words = node.value.split(/\s+/);
      for (const word of words) checkText(word);
      checkWords(words);
      // The content of a settings file.
      if (!node.value.includes("\n")) return;
      for (const line of node.value.split("\n")) {
        const setting =
          /^\s*(?:-\s*)?["']?([\w.-]+)["']?\s*[:=]\s*["']?([^"']+)/.exec(line);
        if (setting) check(setting[1], setting[2]);
      }
    },
  });
  for (const line of content.split("\n")) {
    const comment =
      /(?:^|\s)#+\s*(?:-\s*)?["']?([\w.-]+)["']?\s*[:=]\s*["']?([^\s"']{6,})["']?(?:\s|$)/.exec(
        line,
      );
    if (comment) check(comment[1], comment[2]);
  }
  return found;
}

function isSecret(name: string, value: unknown): boolean {
  const upper = name.toUpperCase();
  if (!secretName.test(upper) || harmlessName.test(upper)) return false;
  if (value === null || typeof value === "boolean") return false;
  const text = String(value).trim();
  if (/^(file:|\/run\/secrets\/)/.test(text)) return false;
  // `${NAME:-secret}` holds a secret too, but `${NAME}` and `${NAME:?Set it}` don't.
  return text.replace(/\$\{\w+(:?\?[^}]*|:?-)?\}|\$\w+/g, "") !== "";
}

/** Says the first thing in which the containers differ from the file. Never says a value, since it can be secret. */
export async function differsFromContainers(
  host: Host,
  file: Resolved,
  containers: Container[],
): Promise<string | undefined> {
  const services = new Map(Object.entries(file.services));
  for (const container of containers) {
    const name = nameOf(container);
    const service = services.get(serviceOf(container));
    if (!service) return `The container ${name} isn't in the Compose file.`;
    const differs = (what: string) =>
      `The ${what} of the container ${name} isn't what the Compose file says.`;

    if (service.image !== container.Config.Image) return differs("image");
    if (
      service.command &&
      !Bun.deepEquals(service.command, container.Config.Cmd)
    ) {
      return differs("command");
    }

    const image = JSON.parse(
      await output(
        host,
        ["docker", "image", "inspect", container.Image],
        `The image of ${name} is gone.`,
      ),
    )[0].Config as {
      Env?: string[] | null;
      Labels?: Record<string, string> | null;
    };
    const environment = {
      ...variables(image.Env ?? []),
      ...withoutNull(service.environment ?? {}),
    };
    const variable = differentKey(environment, environmentOf(container));
    if (variable) return differs(`variable ${variable}`);
    const label = differentKey(
      { ...image.Labels, ...service.labels },
      Object.fromEntries(
        Object.entries(container.Config.Labels ?? {}).filter(
          ([key]) => !key.startsWith("com.docker.compose."),
        ),
      ),
    );
    if (label) return differs(`label ${label}`);

    if (!sameList(wantedMounts(file, service), actualMounts(container))) {
      return differs("list of volumes");
    }
    if (!sameList(wantedPorts(service), actualPorts(container))) {
      return differs("list of ports");
    }
    if (!service.network_mode) {
      const wanted = Object.keys(service.networks ?? {}).map(
        (key) => file.networks?.[key]?.name ?? key,
      );
      const actual = Object.keys(container.NetworkSettings.Networks ?? {});
      if (!sameList(wanted, actual)) return differs("list of networks");
    }
  }
  const there = new Set(containers.map(serviceOf));
  const missing = [...services.keys()].find((service) => !there.has(service));
  return missing && `The Compose file has ${missing}, but it has no container.`;
}

const withoutNull = (values: Record<string, string | null>) =>
  Object.fromEntries(
    Object.entries(values).filter(([, value]) => value !== null),
  ) as Record<string, string>;

function differentKey(
  wanted: Record<string, string>,
  actual: Record<string, string>,
): string | undefined {
  return Object.keys({ ...wanted, ...actual }).find(
    (key) => wanted[key] !== actual[key],
  );
}

const sameList = (first: string[], second: string[]) =>
  Bun.deepEquals([...new Set(first)].sort(), [...new Set(second)].sort());

function wantedMounts(file: Resolved, service: Resolved["services"][string]) {
  return (service.volumes ?? [])
    .filter(({ type, source }) => ["bind", "volume"].includes(type) && source)
    .map(({ type, source, target, read_only }) => {
      const from =
        type === "volume" ? (file.volumes?.[source!]?.name ?? source) : source;
      return `${from} ${target} ${read_only ? "ro" : "rw"}`;
    });
}

function actualMounts({ Mounts }: Container) {
  return (
    Mounts.filter(({ Type }) => ["bind", "volume"].includes(Type))
      // The image itself asks for a volume without a name.
      .filter(({ Name }) => !/^[0-9a-f]{64}$/.test(Name ?? ""))
      // Compose mounts the files under "secrets" and "configs" there.
      .filter(({ Destination }) => !Destination.startsWith("/run/secrets/"))
      .map(
        ({ Type, Name, Source, Destination, RW }) =>
          `${Type === "volume" ? Name : Source} ${Destination} ${RW ? "rw" : "ro"}`,
      )
  );
}

const portText = (address = "", outside = "", inside: string) =>
  `${address === "0.0.0.0" ? "" : address} ${outside} ${inside}`;

const wantedPorts = (service: Resolved["services"][string]) =>
  (service.ports ?? []).map(({ host_ip, published, target, protocol }) =>
    portText(host_ip, published, `${target}/${protocol ?? "tcp"}`),
  );

const actualPorts = ({ HostConfig }: Container) =>
  Object.entries(HostConfig.PortBindings ?? {}).flatMap(([inside, bindings]) =>
    (bindings ?? []).map(({ HostIp, HostPort }) =>
      portText(HostIp, HostPort === "0" ? "" : HostPort, inside),
    ),
  );

/** Copies the data and the Compose file of a part that runs. Resolves to the folder with the copy. */
export async function backupBeforeTakeover(
  existing: Existing,
  { host, folder }: Pick<Target, "host" | "folder">,
): Promise<string> {
  const container = await mainContainer(existing, host);
  const target = await newBackupFolder(folder, existing.part);
  try {
    if (existing.part === "komodo") {
      await backupKomodo(host, container, target);
    } else {
      await backupCertificates(host, container, target);
    }
    const [file] = existing.files;
    if (file && (await exists(file))) {
      await copyFile(file, join(target, "compose.yaml"));
    }
    return target;
  } catch (error) {
    await rm(target, { recursive: true, force: true });
    throw error;
  }
}

async function backupKomodo(host: Host, container: Container, target: string) {
  const core = nameOf(container);
  if (!container.State.Running) {
    throw new Problem(
      `Komodo doesn't run, so its database can't be backed up. Start it with: docker start ${core}`,
    );
  }
  const inside = "/tmp/snakeden-backup";
  const failure = "Komodo's database couldn't be backed up.";
  const remove = () => host.run(["docker", "exec", core, "rm", "-rf", inside]);
  await remove();
  try {
    await output(
      host,
      [
        ...["docker", "exec", core],
        ...["km", "database", "backup", "-y", "-f", inside],
      ],
      failure,
      { timeout: 60 * 60 * 1000 },
    );
    await copyOut(host, `${core}:${inside}`, join(target, "database"), failure);
  } finally {
    await remove();
  }
  await copyOut(
    host,
    `${core}:/config/keys`,
    join(target, "keys"),
    "Komodo's keys couldn't be backed up.",
  );
  const database = await sizes(join(target, "database"));
  const users = [...database].find(([file]) => file.endsWith("/User.gz"));
  if (!users || users[1] === 0) {
    throw new Problem(`${failure} The copy has no users in it.`);
  }
  const keys = await sizes(join(target, "keys"));
  if (keys.size === 0 || [...keys.values()].includes(0)) {
    throw new Problem(
      `Komodo's keys couldn't be backed up. The folder /config/keys in ${core} is empty.`,
    );
  }
}

async function copyOut(host: Host, from: string, to: string, failure: string) {
  await mkdir(to, { mode: 0o700 });
  await output(host, ["docker", "cp", `${from}/.`, to], failure);
}

async function sizes(folder: string): Promise<Map<string, number>> {
  const found = new Map<string, number>();
  const entries = await readdir(folder, {
    recursive: true,
    withFileTypes: true,
  });
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    found.set(path, (await stat(path)).size);
  }
  return found;
}

async function backupCertificates(
  host: Host,
  container: Container,
  target: string,
) {
  const settings = await traefikSettings(container, host);
  for (const [index, path] of storages(settings).entries()) {
    const content = await readInside(
      host,
      nameOf(container),
      isAbsolute(path) ? path : `/${path}`,
    );
    // Traefik writes the file when it gets the first certificate.
    if (content === undefined) continue;
    await writeFile(join(target, `certificates-${index + 1}.json`), content, {
      mode: 0o600,
    });
  }
}

/** Where Traefik keeps its certificates and their keys. */
function storages(
  settings: Awaited<ReturnType<typeof traefikSettings>>,
): string[] {
  const child = (parent: unknown, name: string) =>
    typeof parent === "object" && parent !== null
      ? Object.entries(parent).find(([key]) => key.toLowerCase() === name)?.[1]
      : undefined;
  const found = Object.values(
    child(settings, "certificatesresolvers") ?? {},
  ).flatMap((resolver) => {
    const acme = child(resolver, "acme");
    if (acme === undefined) return [];
    const storage = child(acme, "storage");
    return [typeof storage === "string" ? storage : "acme.json"];
  });
  return [...new Set(found)];
}
