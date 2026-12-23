import {
  asData,
  asList,
  type Data,
  isData,
  readYaml,
  textsIn,
  variablesIn,
  type Yaml,
} from "./data.ts";
import type { OpenPort, Protocol, Range } from "./ports.ts";
import { readRange } from "./ports.ts";
import { borrowingKeys, powersOf } from "./rights.ts";

export type Mount = {
  type: "bind" | "volume" | "tmpfs" | "other";
  /** As it is in the file, with its variables. Undefined for an anonymous volume. */
  source?: string;
  /** The place in the container. */
  target: string;
  isReadOnly: boolean;
  line: number;
};

export type PublishedPort = {
  /** The address of the machine that it listens on. Undefined for all of them. */
  address?: string;
  /** Undefined when Docker would choose one. */
  published?: Range;
  container: OpenPort;
  line: number;
};

export type Service = {
  name: string;
  image?: string;
  containerName?: string;
  /** By the key of the network in this file, with the other names that the service has there. */
  networks: { key: string; aliases: string[]; priority: number }[];
  /** Such as "host". */
  networkMode?: string;
  mounts: Mount[];
  ports: PublishedPort[];
  /** What nobody could make sense of, for example a port with a variable in it. */
  unreadable: { what: "folder" | "port"; line: number }[];
  labels: Record<string, string>;
  profiles: string[];
  restart?: string;
  /** Files that it takes variables from. */
  envFiles: string[];
  keys: string[];
  /** What would let it out of its container. */
  powers: ReturnType<typeof powersOf>;
  /** Keys that name a container of somebody else. */
  borrowing: string[];
  line: number;
  lineOf: (key: string) => number;
};

export type Compose = {
  /** The name of the project, when the file has one. */
  name?: string;
  services: Service[];
  /** The name on the machine is the key, unless the file says otherwise. */
  networks: {
    key: string;
    name?: string;
    isExternal: boolean;
    line: number;
  }[];
  /** Files under `configs` and `secrets`. */
  files: { source: string; line: number }[];
  /** Keys at the top of the file. */
  keys: string[];
  /** Named volumes. */
  volumes: string[];
  variables: { name: string; isNeeded: boolean; line: number }[];
  lineOf: (key: string) => number;
};

/** Reads what SnakeDen has to know from a Compose file. Docker judges the rest itself. */
export function readCompose(
  text: string,
): { compose: Compose } | { mistake: string; line?: number } {
  const yaml = readYaml(text);
  if ("mistake" in yaml) return yaml;
  const { data, lineOf } = yaml;
  const { services } = data;
  if (!isData(services) || Object.keys(services).length === 0) {
    return { mistake: 'The file needs "services:" with at least one service.' };
  }
  for (const [name, service] of Object.entries(services)) {
    if (!isData(service)) {
      return {
        mistake: `The service ${name} is empty. Give it an image.`,
        line: lineOf(["services", name]),
      };
    }
  }
  return {
    compose: {
      ...(isText(data.name) && { name: data.name }),
      services: Object.entries(services).map(([name, service]) =>
        readService(name, service as Data, yaml),
      ),
      networks: Object.entries(asData(data.networks)).map(([key, value]) => {
        const { name, external } = asData(value);
        return {
          key,
          ...(isText(name) && { name }),
          isExternal: external === true || external === "true",
          line: lineOf(["networks", key]),
        };
      }),
      files: ["configs", "secrets"].flatMap((key) =>
        Object.entries(asData(data[key])).flatMap(([name, value]) => {
          const { file } = asData(value);
          return isText(file)
            ? [{ source: file, line: lineOf([key, name, "file"]) }]
            : [];
        }),
      ),
      keys: Object.keys(data),
      volumes: Object.keys(asData(data.volumes)),
      variables: [...textsIn(data)].flatMap(({ text, path }) =>
        variablesIn(text).map((one) => ({ ...one, line: lineOf(path) })),
      ),
      lineOf: (key) => lineOf([key]),
    },
  };
}

type Lines = Extract<Yaml, { data: Data }>;

function readService(name: string, service: Data, { lineOf }: Lines): Service {
  const at = (...path: (string | number)[]) =>
    lineOf(["services", name, ...path]);
  const mounts = asList(service.volumes).map((entry, i) =>
    readMount(entry, at("volumes", i)),
  );
  const ports = asList(service.ports).map((entry, i) =>
    readPort(entry, at("ports", i)),
  );
  const isMount = (one: Mount | number) => typeof one !== "number";
  const isPort = (one: PublishedPort | number) => typeof one !== "number";
  return {
    name,
    ...(isText(service.image) && { image: service.image }),
    ...(isText(service.container_name) && {
      containerName: service.container_name,
    }),
    networks: readNetworks(service),
    ...(isText(service.network_mode) && { networkMode: service.network_mode }),
    mounts: mounts.filter(isMount),
    ports: ports.filter(isPort),
    unreadable: [
      ...mounts.flatMap((line) =>
        typeof line === "number" ? [{ what: "folder" as const, line }] : [],
      ),
      ...ports.flatMap((line) =>
        typeof line === "number" ? [{ what: "port" as const, line }] : [],
      ),
    ],
    labels: readLabels(service.labels),
    profiles: asList(service.profiles).map(String),
    ...(service.restart !== undefined && { restart: String(service.restart) }),
    envFiles: [service.env_file ?? []].flat().flatMap((one) => {
      const path = isData(one) ? one.path : one;
      return isText(path) ? [path] : [];
    }),
    keys: Object.keys(service),
    powers: powersOf(service),
    borrowing: borrowingKeys(service),
    line: at(),
    lineOf: (key) => at(key),
  };
}

function readNetworks({ networks, network_mode }: Data): Service["networks"] {
  if (network_mode !== undefined) return [];
  const list = Array.isArray(networks)
    ? networks.map((key) => ({ key: String(key), aliases: [], priority: 0 }))
    : Object.entries(asData(networks)).map(([key, value]) => ({
        key,
        aliases: asList(asData(value).aliases).map(String),
        // Docker sends what leaves through the network with the highest one.
        priority: Number(asData(value).gw_priority ?? 0) || 0,
      }));
  return list.length > 0
    ? list
    : [{ key: "default", aliases: [], priority: 0 }];
}

/** Returns the line when it can't be read. */
function readMount(entry: unknown, line: number): Mount | number {
  if (isData(entry)) {
    const { type, source, target, read_only } = entry;
    if (!isText(target)) return line;
    return {
      type:
        type === "bind" || type === "volume" || type === "tmpfs"
          ? type
          : "other",
      ...(isText(source) && { source }),
      target,
      isReadOnly: read_only === true,
      line,
    };
  }
  if (!isText(entry)) return line;
  // A colon can also be in a variable, as in "${NAME:-value}".
  const pieces = entry.match(/(?:\$\{[^}]*\}|[^:])+/g) ?? [];
  const [first, target, options = ""] = pieces;
  if (first === undefined || pieces.length > 3) return line;
  if (target === undefined) {
    return { type: "volume", target: first, isReadOnly: false, line };
  }
  return {
    type: /^[/.~$]/.test(first) ? "bind" : "volume",
    source: first,
    target,
    isReadOnly: options.split(",").includes("ro"),
    line,
  };
}

/** Returns the line when it can't be read. */
function readPort(entry: unknown, line: number): PublishedPort | number {
  let address: unknown;
  let published: string | undefined;
  let target: string;
  let protocol: string;
  if (isData(entry)) {
    address = entry.host_ip;
    published =
      entry.published === undefined ? undefined : String(entry.published);
    target = String(entry.target);
    protocol = String(entry.protocol ?? "tcp");
  } else {
    const parts =
      /^(?:(?:(\[[\da-f:.]+\]|[\d.]+):)?([\d-]*):)?([\d-]+)(?:\/(\w+))?$/i.exec(
        String(entry),
      );
    if (!parts) return line;
    address = parts[1];
    published = parts[2] || undefined;
    target = parts[3]!;
    protocol = parts[4]?.toLowerCase() ?? "tcp";
  }
  const range = published === undefined ? undefined : readRange(published);
  const container = readRange(target);
  if (!container || (published !== undefined && !range)) return line;
  if (protocol !== "tcp" && protocol !== "udp") return line;
  return {
    ...(isText(address) &&
      !isEveryAddress(address) && {
        address: address.replace(/^\[|\]$/g, ""),
      }),
    ...(range && { published: range }),
    container: { ...container, protocol: protocol as Protocol },
    line,
  };
}

const isEveryAddress = (address: string) =>
  /^(0\.0\.0\.0|\[?::\]?)$/.test(address);

function readLabels(value: unknown): Record<string, string> {
  if (Array.isArray(value)) {
    return Object.fromEntries(
      value.map((entry) => {
        const [name = "", ...rest] = String(entry).split("=");
        return [name, rest.join("=")];
      }),
    );
  }
  return Object.fromEntries(
    Object.entries(asData(value)).map(([name, one]) => [
      name,
      String(one ?? ""),
    ]),
  );
}

/** The network that Traefik and the apps share. The agent makes it on every machine. */
export const sharedNetwork = "proxy";

/**
 * How the agent makes that network. Traefik has a fixed address, because some apps trust only what comes
 * from there. Docker gives addresses from the range to all others, so that nobody else gets that one.
 */
export const sharedNetworkRange = {
  subnet: "172.30.255.0/24",
  gateway: "172.30.255.1",
  range: "172.30.255.128/25",
  traefik: "172.30.255.2",
};

/** The key of the shared network in this file, when the file has it. */
export const sharedNetworkKey = ({ networks }: Compose) =>
  networks.find(({ key, name = key }) => name === sharedNetwork)?.key;

/** The names that other apps on the machine reach this service by. */
export function sharedNamesOf(compose: Compose, service: Service): string[] {
  const key = sharedNetworkKey(compose);
  const network = service.networks.find((one) => one.key === key);
  if (!network) return [];
  const { name, containerName } = service;
  return [
    ...new Set([
      name,
      ...(containerName ? [containerName] : []),
      ...network.aliases,
    ]),
  ];
}

const isText = (value: unknown): value is string =>
  typeof value === "string" && value !== "";
