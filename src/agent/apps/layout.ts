import { join } from "node:path";

/** Where everything of the apps is, below the folder of the agent. */
export type Layout = ReturnType<typeof layoutOf>;
export type AppPaths = ReturnType<Layout["app"]>;

export const layoutOf = (root: string) => ({
  root,
  repo: join(root, "repo.git"),
  states: join(root, "state"),
  /** Traefik watches it. */
  traefik: join(root, "traefik"),
  /** Stays empty, so that Compose finds nothing there. */
  empty: join(root, "empty"),
  /** Data of apps that were removed. */
  removed: join(root, "removed"),
  /** The name of an app has no dot, so what is next to it can't be another app. */
  app: (app: string) => ({
    /** The files from Git, as deployed. */
    folder: join(root, "deployed", app),
    nextFolder: join(root, "deployed", `${app}.next`),
    data: join(root, "apps", app),
    nextData: join(root, "apps", `${app}.next`),
    cache: join(root, "cache", app),
    secrets: join(root, "secrets", app),
    nextSecrets: join(root, "secrets", `${app}.next`),
    snapshots: join(root, "snapshots", app),
    logs: join(root, "logs", app),
    traefik: join(root, "traefik", `${app}.yaml`),
    state: join(root, "state", `${app}.json`),
  }),
});

export const composeFile = "compose.yaml";
export const traefikFile = "traefik.yaml";
export const secretsFile = "secrets.env";
export const secretsFolder = "secrets";
/** In the folder with the secrets of an app. Compose reads it. */
export const envFile = ".env";

/** For machines and apps. It becomes a folder, a Compose project and a name on the network. */
export const isName = (name: string) =>
  name.length <= 40 && /^[a-z0-9]+(-[a-z0-9]+)*$/.test(name);

/** Whether a path is this folder or something in it. */
export const isIn = (folder: string, path: string) =>
  path === folder || path.startsWith(`${folder}/`);
