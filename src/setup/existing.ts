import { exists } from "node:fs/promises";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { Problem } from "../core/drivers.ts";
import {
  appliedFile,
  type Container,
  containersOf,
  environmentOf,
  findContainers,
  inspect,
  labels,
  nameOf,
  parseImage,
  serviceOf,
} from "./compose.ts";
import { ownKomodo, ownProxy, secretFiles } from "./layout.ts";
import type { Existing, Host, KomodoPlace, Part, Proxy } from "./types.ts";

const imageOf: Record<Part, string> = {
  traefik: "traefik",
  komodo: "komodo-core",
};
const title: Record<Part, string> = { traefik: "Traefik", komodo: "Komodo" };

/** Finds the Traefik and the Komodo of this machine, whoever started them. */
export async function findExisting(
  host: Host,
  folder: string,
): Promise<{ traefik?: Existing; komodo?: Existing }> {
  const containers = await findContainers(host);
  const [traefik, komodo] = await Promise.all([
    find(host, folder, "traefik", containers),
    find(host, folder, "komodo", containers),
  ]);
  return { ...(traefik && { traefik }), ...(komodo && { komodo }) };
}

async function find(
  host: Host,
  folder: string,
  part: Part,
  all: Container[],
): Promise<Existing | undefined> {
  const found = all.filter((container) => isMain(part, container));
  const checked = await Promise.all(
    found.map(async (container) => ({
      container,
      ours: await isOurs(folder, part, container),
    })),
  );
  const running = found.filter(({ State }) => State.Running);
  const main =
    checked.find(({ ours }) => ours)?.container ??
    only(
      part,
      running.length > 1 ? running.filter(isOnHttpsPort) : running,
      running,
    ) ??
    found.find(({ Config }) => Config.Labels?.[labels.project]) ??
    found[0];
  if (!main) return undefined;

  const project = main.Config.Labels?.[labels.project];
  const members = project ? await containersOf(host, project) : [main];
  const split = (label: string) =>
    members.flatMap((member) =>
      (member.Config.Labels?.[label] ?? "").split(",").filter(Boolean),
    );
  const workingFolder = main.Config.Labels?.[labels.folder];
  return {
    part,
    ...(project && { project }),
    ours: await isOurs(folder, part, main),
    files: [...new Set(split(labels.files))],
    ...(workingFolder && { workingFolder }),
    // The one that counts comes first.
    services: [main, ...members.filter(({ Id }) => Id !== main.Id)].map(
      (member) => ({
        service: serviceOf(member),
        container: nameOf(member),
        image: member.Config.Image,
        running: member.State.Running,
      }),
    ),
  };
}

export const isMain = (part: Part, { Config }: Container) =>
  parseImage(Config.Image).name === imageOf[part];

const isOnHttpsPort = ({ HostConfig }: Container) =>
  HostConfig.NetworkMode === "host" ||
  Object.values(HostConfig.PortBindings ?? {}).some((bindings) =>
    bindings?.some(({ HostPort }) => HostPort === "443"),
  );

/** The one that counts, or the only one that runs. */
function only(part: Part, likely: Container[], running: Container[]) {
  if (likely.length === 1) return likely[0];
  if (running.length === 0) return undefined;
  throw new Problem(
    `${title[part]} runs ${running.length} times on this machine: ${running.map(nameOf).join(", ")}. Stop the ones that you don't need.`,
  );
}

/** Whether the config repo looks after it. After a takeover, the containers still name their old files. */
async function isOurs(
  folder: string,
  part: Part,
  { Config }: Container,
): Promise<boolean> {
  const files = (Config.Labels?.[labels.files] ?? "")
    .split(",")
    .filter(Boolean);
  const own = ["repo", "applied"].map((name) => `${join(folder, name)}/`);
  if (
    files.length > 0 &&
    files.every((file) => own.some((start) => file.startsWith(start)))
  ) {
    return true;
  }
  const project = Config.Labels?.[labels.project];
  if (!project) return false;
  return (await projectIn(appliedFile(folder, part))) === project;
}

/** Only the Compose file that setup writes for Traefik reads the token. One that moved here doesn't. */
export async function needsCloudflareToken(
  folder: string,
  traefik?: Existing,
): Promise<boolean> {
  if (!traefik) return true;
  if (!traefik.ours) return false;
  for (const path of [appliedFile(folder, "traefik"), ...traefik.files]) {
    if (!(await exists(path))) continue;
    return (await Bun.file(path).text()).includes(secretFiles.traefik);
  }
  return true;
}

/** The name of the project that a Compose file gives itself. */
async function projectIn(file: string): Promise<string | undefined> {
  if (!(await exists(file))) return undefined;
  try {
    return parseYaml(await Bun.file(file).text())?.name;
  } catch {
    return undefined;
  }
}

/** The container of Traefik or of Komodo's Core. */
export async function mainContainer(
  existing: Existing,
  host: Host,
): Promise<Container> {
  const services = existing.services.filter(
    ({ image }) => parseImage(image).name === imageOf[existing.part],
  );
  const service = services.find(({ running }) => running) ?? services[0];
  const [container] = service ? await inspect(host, [service.container]) : [];
  if (container) return container;
  throw new Problem(
    `The container of ${title[existing.part]} is gone. Start setup again.`,
  );
}

type Settings = { [name: string]: Settings | string };

/** Traefik ignores the case of its settings, but not the case of the names in them. */
function get(settings: Settings | string | undefined, path: string) {
  let at = settings;
  for (const name of path.toLowerCase().split(".")) {
    if (typeof at !== "object") return undefined;
    const key: string | undefined = Object.keys(at).find(
      (entry) => entry.toLowerCase() === name,
    );
    at = key === undefined ? undefined : at[key];
  }
  return at;
}

const text = (value: Settings | string | undefined) =>
  typeof value === "string" && value !== "" ? value : undefined;
const names = (value: Settings | string | undefined) =>
  typeof value === "object" ? Object.keys(value) : [];
/** An option without a value, or with settings below it, is on. */
const isOn = (value: Settings | string | undefined) =>
  value !== undefined && text(value)?.toLowerCase() !== "false";

/** Traefik reads only the first of these that it finds: a file, its command, its environment. */
export async function traefikSettings(
  container: Container,
  host: Host,
): Promise<Settings> {
  const flags = parseFlags(container.Args ?? []);
  const environment = environmentOf(container);
  const named =
    text(get(flags, "configfile")) ??
    Object.entries(environment).find(
      ([name]) => name.toUpperCase() === "TRAEFIK_CONFIGFILE",
    )?.[1];
  const files = named
    ? [named]
    : ["toml", "yaml", "yml"].map((end) => `/etc/traefik/traefik.${end}`);
  for (const file of files) {
    const content = await readInside(host, nameOf(container), file);
    if (content !== undefined) return parseFile(file, content);
  }
  if (named) {
    throw new Problem(`Traefik's settings file ${named} can't be read.`);
  }
  if (Object.keys(flags).length > 0) return flags;
  const settings: Settings = {};
  for (const [name, value] of Object.entries(environment)) {
    if (!/^TRAEFIK_/i.test(name)) continue;
    put(settings, name.slice("TRAEFIK_".length).split("_"), value);
  }
  return settings;
}

function parseFlags(args: string[]): Settings {
  const settings: Settings = {};
  for (let index = 0; index < args.length; index++) {
    const match = /^--?([^=]+)(?:=(.*))?$/s.exec(args[index]!);
    if (!match) continue;
    let value = match[2];
    const next = args[index + 1];
    if (value === undefined && next !== undefined && !next.startsWith("-")) {
      value = next;
      index++;
    }
    put(settings, match[1]!.split("."), value ?? "true");
  }
  return settings;
}

function put(settings: Settings, path: string[], value: string) {
  let at = settings;
  const keys = path.map((name) => name.toLowerCase());
  for (const key of keys.slice(0, -1)) {
    const next = at[key];
    at = typeof next === "object" ? next : (at[key] = {});
  }
  const last = keys.at(-1)!;
  // "--providers.docker=true" doesn't take away what "--providers.docker.network" said.
  if (typeof at[last] !== "object") at[last] = value;
}

function parseFile(file: string, content: string): Settings {
  try {
    const parsed: unknown = /\.toml$/i.test(file)
      ? Bun.TOML.parse(content)
      : parseYaml(content);
    return (plain(parsed ?? {}) ?? {}) as Settings;
  } catch {
    throw new Problem(
      `The settings file ${file} has a mistake in it, so setup can't read it.`,
    );
  }
}

function plain(value: unknown): Settings | string {
  if (typeof value !== "object") return String(value);
  return Object.fromEntries(
    Object.entries(value ?? {}).map(([key, entry]) => [key, plain(entry)]),
  );
}

/** Reads a file in a container, also a stopped one. */
export async function readInside(
  host: Host,
  container: string,
  path: string,
): Promise<string | undefined> {
  const { code, out } = await host.run([
    ...["docker", "cp", "--follow-link", `${container}:${path}`, "-"],
  ]);
  // It comes as an archive: a header of 512 bytes with the size in it, then the file.
  const archive = Buffer.from(out);
  const size = parseInt(archive.toString("latin1", 124, 136), 8);
  const isFile = archive[156] === "0".charCodeAt(0) || archive[156] === 0;
  if (code !== 0 || !isFile || Number.isNaN(size)) return undefined;
  return archive.toString("utf8", 512, 512 + size);
}

/** What the den has to know about a Traefik that's there already. */
export async function proxyOf(existing: Existing, host: Host): Promise<Proxy> {
  const container = await mainContainer(existing, host);
  const settings = await traefikSettings(container, host);
  const docker = get(settings, "providers.docker");
  if (!isOn(docker)) {
    throw new Problem(
      "The Traefik on this machine doesn't look for apps in Docker. Turn on its Docker provider: --providers.docker=true",
    );
  }
  if (text(get(docker, "constraints"))) {
    throw new Problem(
      "The Traefik on this machine only shows apps that match its setting providers.docker.constraints. Remove that setting.",
    );
  }
  const entrypoint = httpsEntrypoint(container, settings);
  const labelsOfApps = async () =>
    (await findContainers(host, ["--filter", "label=traefik.enable"])).map(
      ({ Config }) => Config.Labels ?? {},
    );
  const resolver = await certificateResolver(
    settings,
    entrypoint,
    labelsOfApps,
  );
  return {
    entrypoint,
    ...(resolver && { resolver }),
    network:
      networksOf(container).find((name) => name === ownProxy.network) ??
      text(get(docker, "network")) ??
      (await proxyNetworkOf(container, labelsOfApps)),
  };
}

function httpsEntrypoint(container: Container, settings: Settings): string {
  const published = Object.entries(container.HostConfig.PortBindings ?? {})
    .filter(([port]) => !port.endsWith("/udp"))
    .filter(([, bindings]) =>
      bindings?.some(({ HostPort }) => HostPort === "443"),
    )
    .map(([port]) => port.split("/")[0]!);
  const points = get(settings, "entrypoints");
  for (const port of [...published, "443"]) {
    const name = names(points).find((entry) => {
      const address = text(get(points, `${entry}.address`)) ?? "";
      return address.replace(/\/tcp$/i, "").endsWith(`:${port}`);
    });
    if (name) return name;
  }
  throw new Problem(
    "The Traefik on this machine has no entry point for HTTPS. Give it one with the address :443.",
  );
}

/** The addresses of the machine at which a Traefik that's there takes HTTPS. "0.0.0.0" is all of them. */
export async function httpsAddresses(
  existing: Existing,
  host: Host,
): Promise<string[]> {
  const container = await mainContainer(existing, host);
  const settings = await traefikSettings(container, host);
  const entrypoint = httpsEntrypoint(container, settings);
  const inside = text(get(settings, `entrypoints.${entrypoint}.address`)) ?? "";
  const [, address = "", port] =
    /^\[?(.*?)\]?:(\d+)(?:\/\w+)?$/.exec(inside) ?? [];
  const { NetworkMode, PortBindings } = container.HostConfig;
  const all = (one = "") => (one === "" ? "0.0.0.0" : one);
  if (NetworkMode === "host") return [all(address)];
  // HTTP/3 goes over UDP.
  return ["tcp", "udp"].flatMap((protocol) =>
    (PortBindings?.[`${port}/${protocol}`] ?? []).map(({ HostIp }) =>
      all(HostIp),
    ),
  );
}

type Labels = Record<string, string>;

/** Undefined when the entry point brings the certificate by itself. */
async function certificateResolver(
  settings: Settings,
  entrypoint: string,
  labelsOfApps: () => Promise<Labels[]>,
): Promise<string | undefined> {
  const tls = get(settings, `entrypoints.${entrypoint}.http.tls`);
  if (text(get(tls, "certresolver"))) return undefined;
  const resolvers = names(get(settings, "certificatesresolvers"));
  if (resolvers.length === 1) return resolvers[0];
  if (resolvers.length === 0) {
    // The certificate comes from a file of its own.
    if (isOn(tls)) return undefined;
    throw new Problem(
      "The Traefik on this machine gets no certificates. Give it a certificate resolver.",
    );
  }
  const used = usedValues(await labelsOfApps(), /\.tls\.certresolver$/i).filter(
    (name) => resolvers.includes(name),
  );
  if (used.length === 1) return used[0];
  throw new Problem(
    `The Traefik on this machine has several certificate resolvers: ${resolvers.join(", ")}. Name the right one at the entry point: --entrypoints.${entrypoint}.http.tls.certresolver=NAME`,
  );
}

async function proxyNetworkOf(
  container: Container,
  labelsOfApps: () => Promise<Labels[]>,
): Promise<string> {
  const networks = networksOf(container);
  if (networks.length === 1) return networks[0]!;
  const used = usedValues(await labelsOfApps(), /^traefik\.docker\.network$/i);
  const likely = used.filter((name) => networks.includes(name));
  if (likely.length === 1) return likely[0]!;
  const found =
    networks.length === 0
      ? "isn't in a Docker network of its own"
      : `is in several networks: ${networks.join(", ")}`;
  throw new Problem(
    `The Traefik on this machine ${found}. Name the one with the apps: --providers.docker.network=NAME`,
  );
}

function usedValues(all: Labels[], name: RegExp): string[] {
  const values = all.flatMap((entry) =>
    Object.entries(entry)
      .filter(([key]) => name.test(key))
      .map(([, value]) => value),
  );
  return [...new Set(values)];
}

/** Docker's own networks don't know the names of the containers. */
const networksOf = ({ NetworkSettings }: Container) =>
  Object.keys(NetworkSettings.Networks ?? {}).filter(
    (name) => !["bridge", "host", "none"].includes(name),
  );

/**
 * Where the den finds a Komodo that's there already. `apart` is true when the den is in no network with
 * apps yet, so that Komodo isn't the reason that it gets into one.
 */
export async function komodoOf(
  existing: Existing,
  host: Host,
  apart = false,
): Promise<KomodoPlace> {
  const container = await mainContainer(existing, host);
  const core = nameOf(container);
  const environment = environmentOf(container);
  const file = await readInside(host, core, "/config/config.toml");
  const settings = file
    ? parseFile("/config/config.toml", file)
    : ({} as Settings);
  const ssl =
    environment.KOMODO_SSL_ENABLED ?? text(get(settings, "ssl_enabled"));
  if (ssl?.toLowerCase() === "true") {
    throw new Problem(
      "The Komodo on this machine uses HTTPS by itself, and SnakeDen can't check that certificate. Turn off KOMODO_SSL_ENABLED.",
    );
  }
  const port = environment.KOMODO_PORT ?? text(get(settings, "port")) ?? "9120";
  const networks = networksOf(container);
  // The network of the project is only for its own containers, so another one is better. But apps can
  // be in that one, and could then reach the den without Traefik.
  const project = `${existing.project}_default`;
  const network =
    networks.find((name) =>
      apart ? name === ownProxy.network : name !== project,
    ) ??
    networks.find((name) => name === project) ??
    networks[0];
  if (!network) {
    throw new Problem(
      `The Komodo on this machine isn't in a Docker network of its own, so SnakeDen can't reach it. Add the container ${core} to one.`,
    );
  }
  const own = ownKomodo(core);
  const alias = new URL(own.url).hostname;
  const isOwn =
    existing.ours &&
    port === "9120" &&
    container.NetworkSettings.Networks?.[network]?.Aliases?.includes(alias);
  return isOwn
    ? { ...own, network }
    : { core, url: `http://${core}:${port}`, network };
}
