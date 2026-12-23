import type { App } from "./app.ts";

/** How people know an app. */
export type Identity = {
  name: string;
  description?: string;
  /** The address of a picture. */
  icon?: string;
  group?: string;
  links: { label: string; url: string }[];
};

/**
 * Takes the name from app.toml, else from the labels that the start page Homepage uses, else from the
 * folder. The labels of the first service that has a name count for the whole app.
 */
export function identify({ id, settings, compose, traefik }: App): Identity {
  const services = compose?.services ?? [];
  const labels =
    services.find(({ labels }) => labels["homepage.name"])?.labels ?? {};
  const urls = [
    ...services.map(({ labels }) => webUrl(labels["homepage.href"])),
    ...(traefik?.routers ?? [])
      // A router for a path isn't another place to go.
      .filter(({ protocol, path }) => protocol === "http" && path === "/")
      .flatMap(({ hosts }) => hosts.map((host) => webUrl(`https://${host}`))),
  ];
  const links = [...new Set(urls)].flatMap((url) =>
    url ? [{ label: new URL(url).host, url }] : [],
  );
  const icon = iconUrl(labels["homepage.icon"]);
  return {
    name: settings.name ?? (labels["homepage.name"] || readable(id)),
    ...(labels["homepage.description"] && {
      description: labels["homepage.description"],
    }),
    ...(icon && { icon }),
    ...(labels["homepage.group"] && { group: labels["homepage.group"] }),
    links,
  };
}

const readable = (id: string) =>
  id.charAt(0).toUpperCase() + id.slice(1).replaceAll("-", " ");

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

/** Labels are free text, so anything that isn't a web address is dropped, "javascript:" included. */
function webUrl(value: string | undefined): string | undefined {
  if (!value || !URL.canParse(value)) return undefined;
  const url = new URL(value);
  return /^https?:$/.test(url.protocol) ? url.href : undefined;
}
