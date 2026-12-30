/** The folder of the home den in the config repo. */
export const homeApp = "home-den";
/** The one secret in it. */
export const homeSecret = "HOME_DEN_KEY";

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
    # Traefik reaches it in one, and nobody else is there. The other is its own, and leads to the main den
    # over Tailscale.
    networks: { default: { gw_priority: 1 }, den: {} }
    labels:
      homepage.group: System
      homepage.name: Home den
      homepage.icon: ${url}/icons/icon.svg
      homepage.href: ${url}
      homepage.description: Works at home while the main den is away

networks:
  # Only Traefik and SnakeDen are in here.
  den:
    external: true
`,
    "app.toml": `updates = "ask"  # The main den updates it.
owner = "1000:1000"
tailscale = true  # It reaches the main den that way.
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

/**
 * Moves a home den from before into the networks of now. It was with all apps, where one of them could
 * listen in, and all containers could reach other devices in Tailscale. When somebody has changed its
 * networks, everything stays as it is.
 */
export function withNetworks(files: { compose: string; settings: string }) {
  const { settings } = files;
  const before = /^( +)networks: \[(?:proxy|den)\]$/m;
  const compose = before.test(files.compose)
    ? files.compose
        .replace(before, "$1networks: { default: { gw_priority: 1 }, den: {} }")
        .replace(/^(networks:\n(?: +#.*\n)*) {2}proxy:\n/m, "$1  den:\n")
    : files.compose;
  const isNeeded =
    compose.includes("gw_priority:") && !/^tailscale\s*=/m.test(settings);
  return {
    compose,
    settings: isNeeded ? `tailscale = true\n${settings}` : settings,
  };
}

export const imageIn = (compose: string): string | undefined =>
  /^\s+image:\s*["']?((?:\S*\/)?snakeden[:@][^\s"']+)/m.exec(compose)?.[1];
