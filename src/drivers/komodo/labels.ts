import type { App, AppLink } from "../../core/types.ts";

export type Labels = Record<string, string>;
export type LabelledService = { name: string; labels: Labels };

type Presentation = Pick<
  App,
  "name" | "description" | "icon" | "group" | "links"
>;

/**
 * Finds out from container labels how people know an app. One service with a Homepage name gives its
 * identity to the whole app. With several, as in a media app, each gets a tile of its own.
 */
export function present(
  fallbackName: string,
  services: LabelledService[],
): Presentation {
  const named = services.filter(({ labels }) => labels["homepage.name"]);
  const links: AppLink[] = [];
  // Homepage links first, because somebody chose them for people.
  const sources = [homepageLinks, traefikLinks];
  if (named.length > 1) {
    for (const { name, labels } of named) {
      const [link] = sources.flatMap((find) => find(labels));
      if (!link) continue;
      links.push({
        label: labels["homepage.name"]!,
        url: link.url,
        tile: { service: name, ...identity(labels) },
      });
    }
  }
  for (const find of sources) {
    for (const { labels } of services) links.push(...find(labels));
  }

  const only = named.length === 1 ? named[0]!.labels : undefined;
  const groups = new Set(named.map(({ labels }) => labels["homepage.group"]));
  return {
    name: only?.["homepage.name"] ?? readableName(fallbackName),
    ...(only
      ? identity(only)
      : { group: groups.size === 1 ? [...groups][0] : undefined }),
    links: withoutRepeats(links),
  };
}

function identity(labels: Labels) {
  return {
    description: labels["homepage.description"] || undefined,
    icon: iconUrl(labels["homepage.icon"]),
    group: labels["homepage.group"] || undefined,
  };
}

/** TrueNAS puts "ix-" in front of the project name of each of its own apps. */
export function readableName(name: string): string {
  const words = name
    .replace(/^ix-/, "")
    .split(/[-_.\s]+/)
    .filter(Boolean)
    .join(" ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

const cdn = "https://cdn.jsdelivr.net";

/** Turns the short icon names of Homepage into addresses in the same way as Homepage does. */
export function iconUrl(icon: string | undefined): string | undefined {
  if (!icon) return undefined;
  if (icon.startsWith("http")) return webUrl(icon);
  // A path points to a file inside Homepage itself.
  if (icon.startsWith("/")) return undefined;

  // The sets "mdi" and "si" allow a colour at the end, such as "mdi-home-#ff0000".
  const [, name = "", extension = "png"] =
    icon.match(/^(.+?)(?:\.(svg|webp|png))?(?:-#[0-9a-f]{6})?$/i) ?? [];
  const [set = ""] = name.split("-", 1);
  const rest = encodeURIComponent(name.slice(set.length + 1));
  switch (set) {
    case "mdi":
      return `${cdn}/npm/@mdi/svg@latest/svg/${rest}.svg`;
    case "si":
      return `${cdn}/npm/simple-icons@latest/icons/${rest}.svg`;
    case "sh":
      return `${cdn}/gh/selfhst/icons@main/${extension}/${rest}.${extension}`;
    default:
      return `${cdn}/gh/homarr-labs/dashboard-icons/${extension}/${encodeURIComponent(name)}.${extension}`;
  }
}

function homepageLinks(labels: Labels): AppLink[] {
  const url = webUrl(labels["homepage.href"]);
  return url ? [{ label: new URL(url).host, url }] : [];
}

/** Reads the addresses that Traefik serves a container on. TCP routers have other label names. */
export function traefikLinks(labels: Labels): AppLink[] {
  if (labels["traefik.enable"]?.toLowerCase() === "false") return [];

  const found: { host: string; path: string; secure: boolean }[] = [];
  for (const [key, rule] of Object.entries(labels)) {
    const router = key.match(/^traefik\.http\.routers\.([^.]+)\.rule$/i)?.[1];
    if (!router) continue;
    const setting = (name: string) =>
      Object.entries(labels).filter(([other]) =>
        other
          .toLowerCase()
          .startsWith(`traefik.http.routers.${router}.${name}`.toLowerCase()),
      );
    const entryPoints = setting("entrypoints")
      .flatMap(([, value]) => value.split(","))
      .map((value) => value.trim().toLowerCase());
    const secure =
      setting("tls").some(([, value]) => value.toLowerCase() !== "false") ||
      entryPoints.some((name) => name !== "web" && name !== "http");
    const path = arguments_(rule, "Path(?:Prefix)?")[0] ?? "/";
    for (const host of arguments_(rule, "Host")) {
      if (!/^[a-z0-9.-]+$/i.test(host)) continue;
      found.push({ host: host.toLowerCase(), path, secure });
    }
  }

  return (
    found
      // A second router for "/api" of the same host isn't another place to go.
      .filter(
        ({ host, path }) =>
          path === "/" ||
          !found.some((other) => other.host === host && other.path === "/"),
      )
      .sort((a, b) => Number(b.secure) - Number(a.secure))
      .flatMap(({ host, path, secure }) => {
        const url = webUrl(`${secure ? "https" : "http"}://${host}${path}`);
        return url ? [{ label: host, url }] : [];
      })
  );
}

/** The arguments of each matcher in a rule, such as Host(`a`, `b`), unless it is negated. */
function arguments_(rule: string, matcher: string): string[] {
  const calls = rule.matchAll(
    new RegExp(`(?<![!\\w])${matcher}\\(([^)]*)\\)`, "gi"),
  );
  return [...calls].flatMap(([, list = ""]) =>
    [...list.matchAll(/[`"']([^`"']+)[`"']/g)].map(([, value]) => value!),
  );
}

function withoutRepeats(links: AppLink[]): AppLink[] {
  const seen = new Set<string>();
  return links.filter(({ url }) => {
    const address = url.replace(/^https?:\/\//, "").replace(/\/$/, "");
    return !seen.has(address) && seen.add(address);
  });
}

/** Labels are free text, so anything that isn't a web address is dropped, "javascript:" included. */
function webUrl(value: string | undefined): string | undefined {
  if (!value || !URL.canParse(value)) return undefined;
  const url = new URL(value);
  return /^https?:$/.test(url.protocol) ? url.href : undefined;
}
