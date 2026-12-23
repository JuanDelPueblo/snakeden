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
  /** The code of projects whose images are built here. */
  builds: join(root, "builds"),
  /** Data of apps that were removed. */
  removed: join(root, "removed"),
  /** The name of an app has no dot, so what is next to it can't be another app. */
  app: (app: string) => ({
    /** The files from Git, as deployed. */
    folder: join(root, "deployed", app),
    nextFolder: join(root, "deployed", `${app}.next`),
    data: join(root, "apps", app),
    cache: join(root, "cache", app),
    secrets: join(root, "secrets", app),
    nextSecrets: join(root, "secrets", `${app}.next`),
    /** Those of the version before, only while a change goes on. */
    oldSecrets: join(root, "secrets", `${app}.before`),
    snapshots: join(root, "snapshots", app),
    logs: join(root, "logs", app),
    traefik: join(root, "traefik", `${app}.yaml`),
    state: join(root, "state", `${app}.json`),
  }),
});

/** In the folder with the secrets of an app. Compose reads it. */
export const envFile = ".env";

/** Whether a path is this folder or something in it. */
export const isIn = (folder: string, path: string) =>
  path === folder || path.startsWith(`${folder}/`);
