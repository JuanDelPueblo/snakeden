import { contentId } from "../../core/content-id.ts";
import { gitFile } from "../../core/drivers.ts";
import type { App } from "../../core/types.ts";
import { sampleJobs } from "./automations.ts";

/** The first file of an app in Git. */
export const fileOf = (appId: string) => fileNamed(appId, "compose.yaml");

const fileNamed = (appId: string, name: string) =>
  gitFile("example/homelab", "main", `${appId}/${name}`);

/** Where Git has the secrets of an app. */
export const secretsOf = (appId: string) => fileNamed(appId, "secrets.env");

/** The files of an app, by their name in Git. Some are written by hand to show more. */
export function filesOf(app: App): [file: string, text: string][] {
  const text = byHand[app.name] ?? compose(app, app.services);
  const secrets = [...text.matchAll(/\$\{(\w+)\}/g)].map(([, name]) => name!);
  const [link] = app.links;
  const recipe = recipes[app.name];
  return [
    [fileOf(app.id), text],
    ...(recipe
      ? [[fileNamed(app.id, "image/Dockerfile"), recipe] as [string, string]]
      : []),
    [
      fileNamed(app.id, "app.toml"),
      `name = "${app.name}"\nupdates = "${app.updatesItself ? "auto" : "ask"}"\n${provides[app.name] ?? ""}${sampleJobs[app.name] ?? ""}`,
    ],
    ...(link
      ? [
          [fileNamed(app.id, "traefik.yaml"), traefik(app, link.url)] as [
            string,
            string,
          ],
        ]
      : []),
    ...(secrets.length > 0
      ? [
          [
            secretsOf(app.id),
            seal(Object.fromEntries(secrets.map((name) => [name, "x"]))),
          ] as [string, string],
        ]
      : []),
  ];
}

function traefik(app: App, url: string): string {
  const name = app.id.split("/")[1];
  return `http:
  routers:
    ${name}:
      rule: Host(\`${new URL(url).host}\`)
      service: ${name}${behindLogin.has(app.name) ? "\n      middlewares: [authelia]" : ""}
  services:
    ${name}:
      loadBalancer:
        servers:
          - url: http://${name}
${app.name === "Authelia" ? middleware : ""}`;
}

/** What an image is built from, for apps with one of their own. */
const recipes: Record<string, string> = {
  Caddy: `# Caddy with a plugin for certificates of names that only exist at home
FROM caddy:2.10-builder AS build
RUN xcaddy build --with github.com/caddy-dns/desec

FROM caddy:2.10
COPY --from=build /usr/bin/caddy /usr/bin/caddy
`,
};

const provides: Record<string, string> = {
  "Pi-hole": 'provides = "dns"\n',
  Authelia: 'provides = "login"\nmiddleware = "authelia"\n',
};
const behindLogin = new Set(["Grafana", "Homebox", "Syncthing"]);
const middleware = `  middlewares:
    authelia:
      forwardAuth:
        address: http://authelia:9091/api/authz/forward-auth
`;

/** Stands for the keys of all machines. Nothing here is ever really encrypted. */
export const sampleKey = `age1${"q".repeat(58)}`;

/** Looks like a file from SOPS. Nothing here has ever been a secret. */
export function seal(values: Record<string, string>, before = ""): string {
  const known = [...before.matchAll(/^(?!sops_)(\w+)=(.*)$/gm)].map(
    ([, name, value]) => [name!, value!] as const,
  );
  const encrypt = (text: string) =>
    `ENC[AES256_GCM,data:${Buffer.from(contentId(text)).toString("base64").slice(0, 16)},type:str]`;
  const all = new Map([
    ...known,
    ...Object.entries(values).map(
      ([name, value]) =>
        [name, encrypt(`${name} ${value} ${Math.random()}`)] as const,
    ),
  ]);
  const lines = [...all].map((one) => one.join("="));
  return `${lines.join("\n")}\nsops_age__list_0__map_recipient=${sampleKey}\nsops_mac=${encrypt(lines.join())}\nsops_version=3.13.3\n`;
}

function compose(app: App, services: App["services"]): string {
  const folder = `/mnt/tank/apps/${app.id.split("/")[1]}`;
  const parts = services.map(({ name, image }, index) => {
    const lines = [`  ${name}:`, `    image: ${image}`];
    lines.push("    restart: unless-stopped", "    environment:");
    lines.push("      TZ: Europe/Zurich");
    if (image.includes("postgres")) {
      lines.push("      POSTGRES_PASSWORD: ${DB_PASSWORD}");
      lines.push(
        "    volumes:",
        `      - ${folder}/${name}:/var/lib/postgresql`,
      );
    } else {
      lines.push("    volumes:", `      - ${folder}/${name}:/data`);
      if (services[0] === app.services[0] && index === 0) {
        lines.push("    ports:", '      - "8080:80"');
      }
    }
    return `${lines.join("\n")}\n`;
  });
  return `services:\n${parts.join("\n")}`;
}

const byHand: Record<string, string> = {
  SnakeDen: `services:
  snakeden:
    image: ghcr.io/example/snakeden:1.0.0
    restart: unless-stopped
    environment:
      DEN_URL: https://den.example.com
      DEN_PASSWORD: \${DEN_PASSWORD}
      DEN_SESSION_KEY: \${DEN_SESSION_KEY}
      GITHUB_REPO: example/homelab
      GITHUB_TOKEN: \${GITHUB_TOKEN}
      GITHUB_MACHINES_TOKEN: \${GITHUB_MACHINES_TOKEN}
      NTFY_URL: https://ntfy.example.com
      NTFY_TOKEN: \${NTFY_TOKEN}
    volumes:
      - ./data:/data
`,

  Jellyfin: `# Films, series and music
services:
  jellyfin:
    image: jellyfin/jellyfin:10.11.4
    restart: unless-stopped
    user: "1000:1000"
    environment:
      TZ: Europe/Zurich
      # The address that apps on a phone use
      JELLYFIN_PublishedServerUrl: https://jellyfin.example.com
      JELLYFIN_LOG_LEVEL: "info"
      OPENSUBTITLES_PASSWORD: \${OPENSUBTITLES_PASSWORD}
    volumes:
      - /mnt/tank/apps/jellyfin/config:/config
      - /mnt/tank/apps/jellyfin/cache:/cache
      - /mnt/tank/films:/media/films:ro   # The library
      - /mnt/tank/series:/media/series:ro
    ports:
      - "8096:8096"
      - "7359:7359/udp"
    devices:
      - /dev/dri:/dev/dri
`,

  // The two services share their settings, which a form can't show safely.
  Nextcloud: `x-nextcloud: &nextcloud
  image: nextcloud:32-apache
  restart: unless-stopped
  environment:
    PHP_MEMORY_LIMIT: 1024M
    TRUSTED_PROXIES: 192.0.2.0/24
  volumes:
    - /mnt/tank/apps/nextcloud:/var/www/html

services:
  app:
    <<: *nextcloud
    ports: ["8081:80"]
  cron:
    <<: *nextcloud
    entrypoint: /cron.sh
  database:
    image: postgres:18-alpine
    restart: unless-stopped
    environment:
      POSTGRES_USER: nextcloud
      POSTGRES_PASSWORD: \${DB_PASSWORD}
    volumes:
      - database:/var/lib/postgresql

volumes:
  database:
`,
};
