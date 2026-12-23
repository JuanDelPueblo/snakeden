import {
  type AppSettings,
  defaultSettings,
  readAppSettings,
} from "./app-settings.ts";
import {
  type Compose,
  readCompose,
  type Service,
  sharedNamesOf,
} from "./compose.ts";
import type { Files } from "./files.ts";
import { type Problem, reportTo } from "./problem.ts";
import { type Encrypted, readEncryptedValues } from "./sops.ts";
import { readTraefik, type TraefikFile } from "./traefik.ts";

export const composeFile = "compose.yaml";
export const settingsFile = "app.toml";
export const traefikFile = "traefik.yaml";
export const secretsFile = "secrets.env";
/** The names in secrets.env with empty values, for whoever fills it in. */
export const secretsExample = "secrets.env.example";
export const secretsFolder = "secrets";

/** Compose or Docker listen to these themselves, so a secret with such a name would change what they do. */
export const isFreeName = (name: string) =>
  !/^(COMPOSE_|DOCKER_|BUILDKIT_)|^(PATH|HOME|PWD|LC_ALL)$/.test(name);

/** One app, as its folder in the config repo describes it. */
export type App = {
  /** The name of its folder, and of its Compose project. */
  id: string;
  /** Its folder from the top of the repo, such as "home/jellyfin". */
  folder: string;
  /** The files in its folder, by their path in it. */
  files: Files;
  settings: AppSettings;
  /** Missing when the file can't be read. */
  compose?: Compose;
  /** Missing when it has no address, or the file can't be read. */
  traefik?: TraefikFile;
  /** Missing when it has no secrets.env, or the file isn't encrypted. */
  secrets?: Encrypted;
};

/** Reads the files of an app. The problems say which of them can't be read. */
export function readApp(
  folder: string,
  files: Files,
): { app: App; problems: Problem[] } {
  const problems: Problem[] = [];
  const report = (file: string) => reportTo(problems, `${folder}/${file}`);
  const app: App = {
    id: folder.slice(folder.lastIndexOf("/") + 1),
    folder,
    files,
    settings: defaultSettings(),
  };

  const settings = files.get(settingsFile);
  if (settings !== undefined) {
    app.settings = readAppSettings(settings, report(settingsFile));
  }

  const compose = files.get(composeFile);
  if (compose === undefined) {
    report(composeFile)("This file is missing. Every app needs one.");
  } else {
    const read = readCompose(compose);
    if ("mistake" in read) report(composeFile)(read.mistake, read);
    else app.compose = read.compose;
  }

  const traefik = files.get(traefikFile);
  if (traefik !== undefined) {
    const read = readTraefik(traefik);
    if ("mistake" in read) report(traefikFile)(read.mistake, read);
    else app.traefik = read.traefik;
  }

  const secrets = files.get(secretsFile);
  if (secrets !== undefined) app.secrets = readEncryptedValues(secrets);
  return { app, problems };
}

/**
 * The folders that the app mounts from its own data and cache, by their path in there. They have to exist
 * before it starts, because Docker would make them for root.
 */
export function foldersOf({ compose }: App): {
  in: "APP_DATA" | "APP_CACHE";
  path: string;
}[] {
  const mounts = compose?.services.flatMap(({ mounts }) => mounts) ?? [];
  const found = mounts.flatMap(({ type, source = "" }) => {
    const [, name, path = ""] =
      /^\$\{?(APP_DATA|APP_CACHE)\}?(?:\/(.+))?$/.exec(source) ?? [];
    return type === "bind" && name ? [`${name}/${path}`] : [];
  });
  return [...new Set(found)].map((one) => {
    const [name = "", ...path] = one.split("/").filter(Boolean);
    return { in: name as "APP_DATA" | "APP_CACHE", path: path.join("/") };
  });
}

/** Only started for a job, so nobody expects it to run. */
export const isJob = ({ profiles }: Service) => profiles.includes("job");

/** The service of this app that other apps, Traefik among them, reach by this name. */
export const findByName = ({ compose }: App, name: string) =>
  compose?.services.find((one) => sharedNamesOf(compose, one).includes(name));

/**
 * The addresses that must answer when this app is healthy. An address that leads somewhere else, such as
 * to a VM, says nothing about the app.
 */
export function addressesOf(app: App): {
  host: string;
  path: string;
  /** The service of the app that Traefik asks then, such as "http://app:80". */
  server: string;
}[] {
  const { routers = [], services = [] } = app.traefik ?? {};
  return routers.flatMap(({ protocol, service, hosts, path }) => {
    const server = services
      .filter((one) => one.protocol === "http" && one.name === service)
      .flatMap(({ servers }) => servers)
      .find(({ host }) => findByName(app, host))?.url;
    return protocol === "http" && server
      ? hosts.map((host) => ({ host, path, server }))
      : [];
  });
}
