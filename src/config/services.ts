import type { AccessContext, LoginApp } from "./access.ts";
import { accessOf } from "./access.ts";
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

/** What `accessOf` has to know about the other apps of the machine. */
export function accessContext(apps: App[], app: string): AccessContext {
  const login = loginOf(apps);
  return {
    app,
    ...(login && { login }),
    ...(isClosedAtHome(apps) && { isClosed: true }),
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

const isPlainName = (host: string) =>
  host.length <= 253 &&
  /^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z0-9-]*[a-z][a-z0-9-]*$/.test(host);

/**
 * The names under which people open the apps of a machine at home. An app that is only for Tailscale isn't
 * among them, because its machine refuses whoever comes from the network at home.
 */
export function namesAtHome({ apps }: MachineFolder): string[] {
  const names = apps.flatMap(({ id, files, traefik }) => {
    const text = files.get(traefikFile);
    const access = text && accessOf(text, accessContext(apps, id));
    if (access === "tailscale") return [];
    return (traefik?.routers ?? []).flatMap(({ hosts }) => hosts);
  });
  return [...new Set(names)].filter(isPlainName).sort();
}
