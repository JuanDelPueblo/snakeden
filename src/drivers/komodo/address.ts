import type { InstallSite } from "../../core/drivers.ts";
import { isImage } from "./apps.ts";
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

type Route = Reachable & {
  host: string;
  pattern: Pattern;
  middlewares?: string;
  network?: string;
};

/** Not networks that an app can join by name. */
const builtIn = new Set(["bridge", "host", "none"]);

const isTraefik = ({ image }: Reachable) => isImage(image, "traefik");
/** Whoever reaches one of these without Traefik can make up the address of a visitor. */
const isGuarded = ({ image }: Reachable) =>
  isImage(image, "snakeden", "komodo-core");

/**
 * Learns from the labels of the apps on a machine how Traefik finds a new one. It never copies what
 * stands between Traefik and an app, such as a login, but `notes` says so when most apps have that.
 */
export function learnAddress(
  containers: Reachable[],
): Pick<InstallSite, "address"> & { notes: string[] } {
  const all = containers.flatMap(routesOf);
  const ofApps = all.filter((one) => !isGuarded(one));
  const found = ofApps.length > 0 ? ofApps : all;
  const pattern = mostCommon(found.map((one) => one.pattern));
  if (!pattern) return { notes: [] };

  const networks = findNetworks(containers, ofApps);
  if (!networks) {
    return {
      notes: [
        "Traefik shares no network with this machine's apps besides the one of SnakeDen and Komodo, and a new app must not reach those directly. So it gets a number behind the machine's address and no name of its own. Give Traefik a network for apps to change that.",
      ],
    };
  }
  const [shared] = networks;
  const domains = found.map(({ host }) => host.slice(host.indexOf(".") + 1));
  const guarded = ofApps.filter(({ middlewares }) => middlewares);
  const guards = [
    ...new Set(guarded.flatMap((one) => one.middlewares!.split(","))),
  ].map((name) => name.trim());
  const countApps = (routes: Route[]) =>
    new Set(routes.map(({ app }) => app)).size;
  const isUsual = countApps(guarded) * 2 > countApps(ofApps);

  return {
    address: {
      domain: mostCommon(domains),
      networks,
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

/** The addresses of a container that a browser opens with https. */
function routesOf(one: Reachable): Route[] {
  const label = (name: string) =>
    Object.entries(one.labels).find(
      ([key]) => key.toLowerCase() === name.toLowerCase(),
    )?.[1];
  if (label("traefik.enable")?.toLowerCase() === "false") return [];
  const routers = Object.keys(one.labels).flatMap(
    (key) => key.match(/^traefik\.http\.routers\.([^.]+)\.rule$/i)?.[1] ?? [],
  );
  return routers.flatMap((router) => {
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
    if (!link) return [];
    const url = new URL(link.url);
    if (url.protocol !== "https:" || !url.hostname.includes(".")) return [];
    const resolver = of("tls.certresolver");
    return {
      ...one,
      host: url.hostname,
      pattern: {
        entryPoints: of("entrypoints"),
        ...(of("tls")?.toLowerCase() === "true" && { tls: true as const }),
        ...(resolver && { resolver }),
      },
      middlewares: of("middlewares"),
      network: label("traefik.docker.network") || undefined,
    };
  });
}

/**
 * The network in which Traefik finds a new app. Empty when it needs none, and undefined when the only
 * one left is that of the den or of Komodo.
 */
function findNetworks(
  containers: Reachable[],
  ofApps: Route[],
): string[] | undefined {
  const forbidden = new Set(
    containers.filter(isGuarded).flatMap(({ networks }) => networks),
  );
  const isFree = (name: string) => !forbidden.has(name) && !builtIn.has(name);
  const traefik = containers.filter(isTraefik);
  const ofTraefik = traefik.flatMap(({ networks }) => networks);
  // Traefik reaches every container of the machine then.
  const isOnHost = ofTraefik.includes("host");
  const usersOf = (network: string) =>
    new Set(
      containers
        .filter(({ networks }) => networks.includes(network))
        .map(({ app }) => app),
    ).size;

  const named = ofApps.flatMap(({ network }) => network ?? []);
  // The network that an app has for itself isn't shared.
  const shared = ofApps
    .flatMap(({ networks }) => networks)
    .filter((name) => !builtIn.has(name) && usersOf(name) > 1)
    .filter((name) => ofTraefik.length === 0 || ofTraefik.includes(name));
  const known = [
    mostCommon(named.filter(isFree)),
    mostCommon(shared.filter(isFree)),
  ];
  const own = ofTraefik
    .filter(isFree)
    .toSorted((a, b) => usersOf(b) - usersOf(a));
  const [best] = [
    ...known,
    ...(isOnHost ? [] : own),
    // The apps that are there can reach the den already, so one more changes nothing.
    mostCommon(named),
    mostCommon(shared),
  ].filter((name) => name !== undefined);
  if (best) return [best];
  return isOnHost || ofApps.length > 0 ? [] : undefined;
}
