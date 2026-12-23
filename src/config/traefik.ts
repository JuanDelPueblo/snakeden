import { asData, asList, isData, readYaml } from "./data.ts";

export type Router = {
  name: string;
  protocol: "http" | "tcp" | "udp";
  /** The host names in its rule, without patterns. */
  hosts: string[];
  /** Its rule says nothing about the host. */
  isForAnyHost: boolean;
  /** The path that its rule asks for, or "/". */
  path: string;
  /** The service in the same file. */
  service?: string;
  middlewares: string[];
  /** Its rule asks for more than a host and a path, for example for the address of the visitor. */
  isSpecial: boolean;
  line: number;
};

export type Middleware = {
  name: string;
  protocol: "http" | "tcp";
  /** What it does, such as "headers" or "forwardAuth". */
  kind: string;
  /** The addresses that an `ipAllowList` lets in, unless it has other conditions. */
  ranges?: string[];
  line: number;
};

export type TraefikService = {
  name: string;
  protocol: "http" | "tcp" | "udp";
  /** `url` is only there for HTTP. */
  servers: { host: string; port?: number; url?: string; line: number }[];
  line: number;
};

/** The settings of Traefik that belong to one app. */
export type TraefikFile = {
  routers: Router[];
  services: TraefikService[];
  middlewares: Middleware[];
};

export function readTraefik(
  text: string,
): { traefik: TraefikFile } | { mistake: string; line?: number } {
  if (text.includes("{{")) {
    return {
      mistake:
        "Traefik would run what is between {{ and }}, and the checks can't. Write the values themselves, also in comments.",
      line: text.slice(0, text.indexOf("{{")).split("\n").length,
    };
  }
  const yaml = readYaml(text);
  if ("mistake" in yaml) return yaml;
  const { data, lineOf } = yaml;
  const traefik: TraefikFile = { routers: [], services: [], middlewares: [] };
  for (const protocol of ["http", "tcp", "udp"] as const) {
    const part = asData(data[protocol]);
    for (const [name, value] of Object.entries(asData(part.routers))) {
      const { rule, service, middlewares } = asData(value);
      const text = typeof rule === "string" ? rule : "";
      traefik.routers.push({
        name,
        protocol,
        hosts: [...argumentsOf(text, "Host"), ...argumentsOf(text, "HostSNI")]
          .filter((host) => host !== "*")
          .map((host) => host.toLowerCase()),
        isForAnyHost: !/Host(Regexp|SNI|SNIRegexp)?\(/i.test(text),
        path: argumentsOf(text, "Path(?:Prefix)?")[0] ?? "/",
        ...(typeof service === "string" && { service }),
        middlewares: asList(middlewares).map(String),
        isSpecial: /!|\b(?!Host\(|PathPrefix\(|Path\()\w+\(/i.test(text),
        line: lineOf([protocol, "routers", name]),
      });
    }
    for (const [name, value] of Object.entries(asData(part.services))) {
      const { servers } = asData(asData(value).loadBalancer);
      traefik.services.push({
        name,
        protocol,
        servers: asList(servers).flatMap((server, i) => {
          const { url, address } = asData(server);
          const place = readServer(url ?? address);
          const path = [protocol, "services", name, "loadBalancer", "servers"];
          if (!place) return [];
          return [
            {
              ...place,
              ...(typeof url === "string" && { url }),
              line: lineOf([...path, i]),
            },
          ];
        }),
        line: lineOf([protocol, "services", name]),
      });
    }
    if (protocol === "udp") continue;
    for (const [name, value] of Object.entries(asData(part.middlewares))) {
      const line = lineOf([protocol, "middlewares", name]);
      const [kind = "", settings] = Object.entries(asData(value))[0] ?? [];
      const { sourceRange, ...conditions } = asData(settings);
      const isPlain =
        kind === "ipAllowList" && Object.keys(conditions).length === 0;
      traefik.middlewares.push({
        ...{ name, protocol, kind, line },
        ...(isPlain && { ranges: asList(sourceRange).map(String) }),
      });
    }
  }
  if (!["http", "tcp", "udp", "tls"].some((key) => isData(data[key]))) {
    return {
      mistake:
        "This file has no addresses. Begin with http:, or remove the file.",
    };
  }
  return { traefik };
}

/** An address on the web such as "http://app:80", or "app:25" for TCP and UDP. */
function readServer(
  value: unknown,
): { host: string; port?: number } | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.includes("://") ? value : `tcp://${value}`;
  if (!URL.canParse(text)) return undefined;
  const { hostname, port } = new URL(text);
  return { host: hostname, ...(port && { port: Number(port) }) };
}

/** The arguments of each matcher in a rule, such as Host(`a`) || Host(`b`), unless it is negated. */
function argumentsOf(rule: string, matcher: string): string[] {
  const calls = rule.matchAll(
    new RegExp(`(?<![!\\w])${matcher}\\(([^)]*)\\)`, "gi"),
  );
  return [...calls].flatMap(([, list = ""]) =>
    [...list.matchAll(/[`"']([^`"']+)[`"']/g)].map(([, value]) => value!),
  );
}
