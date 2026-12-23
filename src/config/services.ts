import {
  type AccessContext,
  hostsWithoutTailscale,
  type LoginApp,
  ownTailscaleName,
  type Reach,
} from "./access.ts";
import { isPrivateAddress } from "./private-address.ts";
import { type App, traefikFile } from "./app.ts";
import type { MachineFolder } from "./check-repo.ts";
import { readImage } from "./image.ts";
import { identify } from "./identity.ts";

/** What some apps of a machine do for the others: a login in front of them, and their names at home. */

/** The app that puts a login in front of others. */
export function loginOf(apps: App[]): LoginApp | undefined {
  for (const app of apps) {
    const { provides } = app.settings;
    if (provides?.kind !== "login") continue;
    const [host = ""] = (app.traefik?.routers ?? [])
      .filter(({ protocol }) => protocol === "http")
      .flatMap(({ hosts }) => hosts);
    const domain = host.slice(host.indexOf(".") + 1);
    return {
      ...{ app: app.id, name: identify(app).name },
      middleware: provides.middleware,
      ...(domain.includes(".") && { domain }),
    };
  }
  return undefined;
}

/** The names of the apps that ask this one for a login. */
export function appsBehind(apps: App[], login: string): string[] {
  const own = loginOf(apps);
  if (own?.app !== login) return [];
  return apps
    .filter(({ traefik }) =>
      traefik?.routers.some(({ middlewares }) =>
        middlewares.some(
          (name) => name.replace(/@file$/, "") === own.middleware,
        ),
      ),
    )
    .map((app) => identify(app).name);
}

/** What `accessOf` has to know about the other apps of the machine. */
export function accessContext(
  { apps, machine }: Pick<MachineFolder, "apps" | "machine">,
  app: string,
): AccessContext {
  const login = loginOf(apps);
  const isLent = apps.some(
    ({ id, files }) =>
      id !== app && files.get(traefikFile)?.includes(ownTailscaleName(app)),
  );
  return {
    app,
    ...(login && { login }),
    ...(isLent && { isLent }),
    reach: reachOf({ apps, machine }),
    middlewares: apps
      .filter(({ id }) => id !== app)
      .flatMap((one) =>
        (one.traefik?.middlewares ?? [])
          .filter(({ protocol }) => protocol === "http")
          .map(({ name, kind, ranges }) => ({
            ...{ name, kind },
            ...(ranges && { ranges }),
            ...(isTraefik(one) && { isShared: true as const }),
          })),
      ),
  };
}

export const isTraefik = ({ compose }: App) =>
  compose?.services.some(
    ({ image }) =>
      image && readImage(image).name.split("/").at(-1) === "traefik",
  ) ?? false;

/** Whether the firewall keeps everybody but Tailscale away from the Traefik of a machine. */
export function isClosedAtHome(apps: App[]): boolean {
  const all = apps.filter(isTraefik);
  return all.length > 0 && all.every(({ settings }) => settings.isClosed);
}

export function reachOf({
  apps,
  machine,
}: Pick<MachineFolder, "apps" | "machine">): Reach {
  if (isClosedAtHome(apps)) return "tailscale";
  const [address] = machine.network?.address.split("/") ?? [];
  return address && !isPrivateAddress(address) ? "internet" : "unknown";
}

const isPlainName = (host: string) =>
  host.length <= 253 &&
  /^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z0-9-]*[a-z][a-z0-9-]*$/.test(host);

/**
 * The names under which people open the apps of a machine at home. An address that is only for Tailscale
 * isn't among them, because its machine refuses whoever comes from the network at home.
 */
export function namesAtHome(folder: MachineFolder): string[] {
  const names = folder.apps.flatMap(({ id, files }) =>
    hostsWithoutTailscale(
      files.get(traefikFile) ?? "",
      accessContext(folder, id),
    ),
  );
  return [...new Set(names)].filter(isPlainName).sort();
}
