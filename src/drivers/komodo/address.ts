import type { InstallSite } from "../../core/drivers.ts";
import { type Labels, traefikLinks } from "./labels.ts";
import { mostCommon } from "./layout.ts";

/** A running container, as far as its address is concerned. */
export type Reachable = {
  /** What it belongs to. An app with many parts counts once for each address. */
  app: string;
  image: string;
  labels: Labels;
  /** The names that Docker has for its networks. */
  networks: string[];
};

type Pattern = {
  entryPoints?: string;
  tls?: true;
  resolver?: string;
};

/**
 * Learns from the labels of the apps on a machine how Traefik finds a new one. It never copies what
 * stands between Traefik and an app, such as a login, but `notes` says so when most apps have that.
 */
export function learnAddress(
  containers: Reachable[],
): Pick<InstallSite, "address"> & { notes: string[] } {
  const found = containers.flatMap((one) => {
    const label = (name: string) =>
      Object.entries(one.labels).find(
        ([key]) => key.toLowerCase() === name.toLowerCase(),
      )?.[1];
    return routersOf(one.labels).flatMap((router) => {
      const of = (name: string) =>
        label(`traefik.http.routers.${router}.${name}`);
      const start = `traefik.http.routers.${router}.`.toLowerCase();
      const [link] = traefikLinks(
        Object.fromEntries(
          Object.entries(one.labels).filter(([key]) =>
            key.toLowerCase().startsWith(start),
          ),
        ),
      );
      if (!link || label("traefik.enable")?.toLowerCase() === "false")
        return [];
      const url = new URL(link.url);
      if (url.protocol !== "https:" || !url.hostname.includes(".")) return [];
      const resolver = of("tls.certresolver");
      const pattern: Pattern = {
        entryPoints: of("entrypoints"),
        ...(of("tls")?.toLowerCase() === "true" && { tls: true }),
        ...(resolver && { resolver }),
      };
      return {
        ...one,
        host: url.hostname,
        pattern,
        middlewares: of("middlewares"),
        network: label("traefik.docker.network"),
      };
    });
  });
  const pattern = mostCommon(found.map((one) => one.pattern));
  if (!pattern) return { notes: [] };

  const network = mostCommon(
    found.flatMap((one) => one.network ?? []).filter((name) => name !== ""),
  );
  const shared = network ?? findShared(containers, found);
  const domains = found.map(({ host }) => host.slice(host.indexOf(".") + 1));
  const apps = new Set(found.map(({ app }) => app));
  const guarded = found.filter(({ middlewares }) => middlewares);
  const guards = [
    ...new Set(guarded.flatMap((one) => one.middlewares!.split(","))),
  ].map((name) => name.trim());
  const isUsual = new Set(guarded.map(({ app }) => app)).size * 2 > apps.size;

  return {
    address: {
      domain: mostCommon(domains),
      networks: shared ? [shared] : [],
      labels: (name, host, port) => {
        const router = `traefik.http.routers.${name}`;
        return {
          "traefik.enable": "true",
          ...(shared && { "traefik.docker.network": shared }),
          [`${router}.rule`]: `Host(\`${host}\`)`,
          ...(pattern.entryPoints && {
            [`${router}.entrypoints`]: pattern.entryPoints,
          }),
          ...(pattern.tls && { [`${router}.tls`]: "true" }),
          ...(pattern.resolver && {
            [`${router}.tls.certresolver`]: pattern.resolver,
          }),
          [`traefik.http.services.${name}.loadbalancer.server.port`]:
            String(port),
        };
      },
    },
    notes: isUsual
      ? [
          `Most other apps on this machine have something in front of them, such as a login: ${guards.join(", ")}. This app doesn't get that by itself. Add it in the settings of the app if you want it.`,
        ]
      : [],
  };
}

function routersOf(labels: Labels): string[] {
  return Object.keys(labels).flatMap(
    (key) => key.match(/^traefik\.http\.routers\.([^.]+)\.rule$/i)?.[1] ?? [],
  );
}

/** The network that Traefik shares with the most apps. The one that an app has for itself isn't it. */
function findShared(
  containers: Reachable[],
  found: { networks: string[] }[],
): string | undefined {
  const own = new Set(["bridge", "host", "none"]);
  const usersOf = (network: string) =>
    new Set(
      containers
        .filter(({ networks }) => networks.includes(network))
        .map(({ app }) => app),
    ).size;
  const traefik = containers
    .filter(({ image }) => /(^|\/)traefik(:|@|$)/.test(image))
    .flatMap(({ networks }) => networks);
  const names = found
    .flatMap(({ networks }) => networks)
    .filter((name) => !own.has(name) && usersOf(name) > 1);
  return (
    mostCommon(names.filter((name) => traefik.includes(name))) ?? //
    mostCommon(names)
  );
}
