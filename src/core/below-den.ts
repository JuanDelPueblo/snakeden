import type { Dens } from "./types.ts";

/** The name of the home den, below that of the main one, so that one login is good for both. */
export function homeUrlOf(main: URL): string {
  const url = new URL(main);
  url.hostname = `home.${main.hostname}`;
  return url.origin;
}

/** One of these below the name of the main den. It would get the login that both dens share. */
export const hostBelow = (main: string, home: string, hosts: string[]) =>
  hosts.find((host) => host.endsWith(`.${main}`) && host !== home);

/** Why an app can't have one of these addresses while there is a home den. */
export function whyTooClose(dens: Dens, hosts: string[]): string | undefined {
  if (dens.role !== "main" || !dens.home) return undefined;
  const home = new URL(dens.home.url).hostname;
  const main = home.replace(/^home\./, "");
  const host = hostBelow(main, home, hosts);
  return (
    host &&
    `${host} is below ${main}. Browsers would send your login for SnakeDen to this app too, because the home den shares it. Choose another address.`
  );
}
