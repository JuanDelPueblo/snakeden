/** The folder of the home den in the config repo. */
export const homeApp = "home-den";
/** The one secret in it. */
export const homeSecret = "HOME_DEN_KEY";

/** The name of the home den, below that of the main one, so that one login is good for both. */
export function homeUrlOf(main: URL): string {
  const url = new URL(main);
  url.hostname = `home.${main.hostname}`;
  return url.origin;
}

/** Another site below the name of the main den. It would get the login that both dens share. */
export function siteBelow(main: URL, home: string, urls: string[]) {
  return urls
    .flatMap((url) => URL.parse(url)?.hostname ?? [])
    .find(
      (host) =>
        host.endsWith(`.${main.hostname}`) && host !== new URL(home).hostname,
    );
}

export type HomeFiles = {
  /** The image of the main den. */
  image: string;
  mainUrl: string;
  url: string;
};

/** What the config repo needs for a home den, without its secret. */
export function homeFiles({
  image,
  mainUrl,
  url,
}: HomeFiles): Record<string, string> {
  const { host } = new URL(url);
  return {
    "compose.yaml": `# The home den, at ${url}. SnakeDen has made it, and keeps its version the same as that of
# the main den.
services:
  home-den:
    image: ${image}
    restart: unless-stopped
    read_only: true
    security_opt: ["no-new-privileges=true"]
    tmpfs:
      - /tmp
    environment:
      TZ: \${TZ}
      DEN_URL: ${url}
      MAIN_DEN_URL: ${mainUrl}
      ${homeSecret}: \${${homeSecret}}
    volumes:
      - \${APP_DATA}:/data
    networks: [den]
    labels:
      homepage.group: System
      homepage.name: Home den
      homepage.icon: mdi-snake
      homepage.href: ${url}
      homepage.description: Works at home while the main den is away

networks:
  # Only Traefik and SnakeDen are in here.
  den:
    external: true
`,
    "app.toml": `updates = "ask"  # The main den updates it.
owner = "1000:1000"
`,
    "traefik.yaml": `http:
  middlewares:
    # Lets in only devices at home and in your Tailscale network.
    home-den-near:
      ipAllowList:
        sourceRange:
          - 10.0.0.0/8
          - 172.16.0.0/12
          - 192.168.0.0/16
          - 100.64.0.0/10
          - fc00::/7
  routers:
    home-den:
      rule: Host(\`${host}\`)
      middlewares:
        - home-den-near
      service: home-den
      tls:
        # The certificate with the star covers one level only, and this name is one deeper.
        certResolver: letsencrypt
        domains:
          - main: ${host}
  services:
    home-den:
      loadBalancer:
        servers:
          - url: http://home-den:4400
`,
  };
}

/** Puts another image in, and leaves everything else as somebody may have changed it. */
export function withImage(compose: string, image: string): string {
  return compose.replace(
    /^(\s+image:\s*)(["']?)(?:\S*\/)?snakeden[:@]\S*?\2\s*$/m,
    (_, start: string) => `${start}${image}`,
  );
}

/** The first home dens were in the network of all apps, where one of them could listen in. */
export const inOwnNetwork = (compose: string): string =>
  compose
    .replace(/^( +networks: )\[proxy\]$/m, "$1[den]")
    .replace(/^networks:\n {2}proxy:\n/m, "networks:\n  den:\n");

export const imageIn = (compose: string): string | undefined =>
  /^\s+image:\s*["']?((?:\S*\/)?snakeden[:@][^\s"']+)/m.exec(compose)?.[1];
