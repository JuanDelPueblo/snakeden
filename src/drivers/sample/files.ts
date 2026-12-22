import { gitFile } from "../../core/drivers.ts";
import type { App } from "../../core/types.ts";
import { dataFolderOf } from "./data.ts";

/** The first file of an app in Git. */
export const fileOf = (appId: string) => fileNamed(appId, "compose.yaml");

/** What makes an app from its Compose file. */
export const declarationOf = (appId: string) => fileNamed(appId, "app.toml");

/** `secrets` has the names of the stored values, by the names that the Compose file uses for them. */
export function declarationFor(
  appId: string,
  secrets: Record<string, string>,
): string {
  const [machineId, name] = appId.split("/");
  const values = Object.entries(secrets).map(
    ([key, stored]) => `${key} = [[${stored}]]`,
  );
  const lines = [
    "[[stack]]",
    `name = "${name}"`,
    "deploy = true",
    "",
    "[stack.config]",
    `server = "${machineId}"`,
    'repo = "example/homelab"',
    `run_directory = "${appId}"`,
    ...(values.length > 0 ? ['environment = """', ...values, '"""'] : []),
  ];
  return `${lines.join("\n")}\n`;
}

/** What all files of an app begin with. */
export const folderOf = (appId: string) => fileNamed(appId, "");

const fileNamed = (appId: string, name: string) =>
  gitFile("example/homelab", "main", `${appId}/${name}`);

/** The Compose files of an app, by their name in Git. Some are written by hand to show more. */
export function composeFilesOf(app: App): [file: string, text: string][] {
  const written = byHand[app.name];
  if (written) return [[fileOf(app.id), written]];
  if (app.name !== "Grafana") {
    return [[fileOf(app.id), compose(app, app.services)]];
  }
  const [main, ...others] = app.services;
  return [
    [fileOf(app.id), compose(app, [main!])],
    [fileNamed(app.id, "metrics.yaml"), compose(app, others)],
  ];
}

function compose(app: App, services: App["services"]): string {
  const folder = `${dataFolderOf(app.machineId)}/${app.id.split("/")[1]}`;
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
      if (image.includes("immich-server")) {
        lines.push("      - /mnt/tank/photos:/photos");
      }
      if (services[0] === app.services[0] && index === 0) {
        lines.push("    ports:", '      - "8080:80"');
      }
    }
    return `${lines.join("\n")}\n`;
  });
  return `services:\n${parts.join("\n")}`;
}

const byHand: Record<string, string> = {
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
