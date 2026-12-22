import { parse } from "yaml";
import { contentId } from "../../core/content-id.ts";
import {
  type AppInstalls,
  Problem,
  type Undeployed,
} from "../../core/drivers.ts";
import type { App } from "../../core/types.ts";
import { type Labels, present } from "../komodo/labels.ts";
import { dataFolderOf, folderJobs, writeData } from "./data.ts";
import { declarationFor, declarationOf, fileOf, folderOf } from "./files.ts";
import { type Homelab, setAppState, startsBadly } from "./homelab.ts";
import type { Wait } from "./index.ts";

type ComposeService = {
  image?: string;
  labels?: Labels | string[];
  volumes?: (
    | string
    | { type?: string; source?: string; target?: string; read_only?: boolean }
  )[];
};

function servicesIn(compose: string): [string, ComposeService][] {
  const file = parse(compose, { merge: true }) as {
    services?: Record<string, ComposeService>;
  } | null;
  return Object.entries(file?.services ?? {});
}

const servicesOf = ({ files, git }: Homelab, appId: string) =>
  (files.get(appId) ?? []).flatMap((file) => servicesIn(git.get(file) ?? ""));

/** The images that the files of an app name in Git now, by service. */
export const imagesInGit = (
  homelab: Homelab,
  appId: string,
): Record<string, string> =>
  Object.fromEntries(
    servicesOf(homelab, appId).map(([name, { image = "" }]) => [name, image]),
  );

/** The versions that Git has and an app doesn't run. */
export function newImages(
  homelab: Homelab,
  appId: string,
): Undeployed | undefined {
  const app = homelab.apps.find(({ id }) => id === appId);
  const inGit = imagesInGit(homelab, appId);
  const images = Object.fromEntries(
    (app?.services ?? []).flatMap(({ name, image }) =>
      inGit[name] && inGit[name] !== image ? [[name, inGit[name]]] : [],
    ),
  );
  if (Object.keys(images).length === 0) return undefined;
  const files = homelab.files.get(appId) ?? [];
  const contents = Object.fromEntries(
    files.map((file) => [file, contentId(homelab.git.get(file) ?? "")]),
  );
  return {
    id: contentId(JSON.stringify(contents)),
    files: files.map((file) => {
      const path = file.split(":")[1]!;
      return {
        path,
        url: `https://github.com/example/homelab/blob/main/${path}`,
      };
    }),
    images,
    contents,
  };
}

/** Folders of the machine, and the names of places that Docker manages. */
export function writableBy(homelab: Homelab, appId: string) {
  const folders = new Set<string>();
  const managed = new Set<string>();
  for (const [, { volumes = [] }] of servicesOf(homelab, appId)) {
    for (const volume of volumes) {
      const [source = "", , mode = ""] =
        typeof volume === "string"
          ? volume.split(":")
          : [volume.source, volume.target, volume.read_only ? "ro" : ""];
      if (mode.split(",").includes("ro")) continue;
      (source.startsWith("/") ? folders : managed).add(source);
    }
  }
  return { folders: [...folders], managed: [...managed] };
}

function appFrom(machineId: string, name: string, compose: string): App {
  const services = servicesIn(compose);
  const labelled = services.map(([service, { labels = {} }]) => ({
    name: service,
    labels: Object.fromEntries(
      Array.isArray(labels)
        ? labels.map((label) => {
            const [key = "", ...value] = label.split("=");
            return [key, value.join("=")];
          })
        : Object.entries(labels).map(([key, value]) => [key, String(value)]),
    ),
  }));
  return {
    id: `${machineId}/${name}`,
    machineId,
    ...present(name, labelled),
    state: "starting",
    services: services.map(([service, { image = "" }]) => ({
      name: service,
      image,
      state: "starting",
    })),
    updateAvailable: false,
    actions: [],
  };
}

/** The stored values that a declaration asks for, such as `[[PAPERLESS_DB_PASSWORD]]`. */
const storedNames = (declaration: string) =>
  [...declaration.matchAll(/\[\[([A-Z0-9_]+)\]\]/g)].map(([, name]) => name!);

export function appInstalls(
  homelab: Homelab,
  wait: Wait,
  reportApps: () => void,
): AppInstalls {
  const { git, secrets } = homelab;
  /** The apps that have failed on purpose already. The next try works. */
  const failed = new Set<string>();
  function failsNow(appId: string, name: string) {
    if (!appId.endsWith(`/${name}`) || failed.has(appId)) return false;
    failed.add(appId);
    return true;
  }

  function reach(machineId: string) {
    const machine = homelab.machines.find(({ id }) => id === machineId);
    if (!machine) throw new Problem("This machine doesn't exist anymore.", 404);
    if (machine.online === false) {
      throw new Problem(
        `${machine.name} is offline. Turn it on and try again.`,
        409,
      );
    }
    return machine;
  }

  /** What is stopped still has its folders open, until it is taken down. */
  const usersOf = (machineId: string, path: string) =>
    homelab.apps
      .filter(
        ({ id, ...app }) =>
          app.machineId === machineId &&
          !homelab.down.has(id) &&
          writableBy(homelab, id).folders.some((folder) =>
            `${folder}/`.startsWith(`${path}/`),
          ),
      )
      .map(({ name }) => name);
  const jobs = folderJobs(homelab, wait, usersOf);

  return {
    async site(machineId) {
      await wait(300);
      const machine = homelab.machines.find(({ id }) => id === machineId);
      const others = homelab.apps.filter((app) => app.machineId === machineId);
      return {
        problem:
          machine?.online === false
            ? `${machine.name} is offline. Turn it on to install apps there.`
            : undefined,
        takenNames: others.map(({ id }) => id.split("/")[1]!),
        composeFile: (name) => fileOf(`${machineId}/${name}`),
        ...(others.length > 0 && {
          address: {
            domain: "example.com",
            networks: ["web"],
            labels: (name, host, port) => ({
              "traefik.enable": "true",
              [`traefik.http.routers.${name}.rule`]: `Host(\`${host}\`)`,
              [`traefik.http.routers.${name}.entrypoints`]: "https",
              [`traefik.http.services.${name}.loadbalancer.server.port`]:
                String(port),
            }),
          },
          dataFolder: dataFolderOf(machineId),
        }),
      };
    },

    async plan({ machineId, name, secrets: names }) {
      const id = `${machineId}/${name}`;
      return [{ file: declarationOf(id), text: declarationFor(id, names) }];
    },

    async findSecrets(names, mark) {
      await wait(200);
      return new Map(
        names.flatMap((name) => {
          const secret = secrets.get(name);
          return secret ? [[name, secret.mark === mark] as const] : [];
        }),
      );
    },

    async addSecrets(values, mark) {
      await wait(600);
      const known = Object.keys(values).find((name) => secrets.has(name));
      if (known) {
        throw new Problem(`There is a password named ${known} already.`, 409);
      }
      for (const name of Object.keys(values)) secrets.set(name, { mark });
    },

    async removeSecrets(names, mark) {
      await wait(400);
      for (const name of names) {
        if (secrets.get(name)?.mark === mark) secrets.delete(name);
      }
    },

    async add({ machineId, name }, has, progress) {
      const machine = reach(machineId);
      const id = `${machineId}/${name}`;
      progress.step("Starting the app");
      await wait(1500);
      const commit = homelab.commits.at(-1)!;
      const compose = git.get(fileOf(id));
      const declaration = git.get(declarationOf(id));
      if (!(await has(commit)) || !compose || declaration === undefined) {
        throw new Problem("Its files haven't arrived from Git yet. Try again.");
      }
      const missing = storedNames(declaration).find((one) => !secrets.has(one));
      if (missing) {
        throw new Problem(`The password ${missing} isn't stored anymore.`);
      }
      if (failsNow(id, "stuck")) {
        throw new Problem(
          `The app couldn't be downloaded. Check the internet connection of ${machine.name} and try again.`,
        );
      }

      const made = appFrom(machineId, name, compose);
      const known = homelab.apps.find((one) => one.id === id);
      if (!known) homelab.files.set(id, [fileOf(id)]);
      const app = known ?? made;
      if (known) {
        // The apps from the start have no labels in their files that would say how people know them.
        const images = imagesInGit(homelab, id);
        for (const service of known.services) {
          service.image = images[service.name] ?? service.image;
        }
        setAppState(known, "starting");
      } else homelab.apps.push(made);
      homelab.runs.set(id, commit);
      homelab.down.delete(id);
      reportApps();
      progress.step("Checking its health");
      await wait(2500);
      writeData(homelab, machineId, writableBy(homelab, id).folders);
      const isSick = failsNow(id, "sick") || startsBadly(app, "update");
      setAppState(app, isSick ? "unhealthy" : "running");
      if (!isSick) {
        homelab.alerts = homelab.alerts.filter((one) => one.appId !== id);
      }
      reportApps();
      if (isSick) {
        throw new Problem(
          `${app.name} started, but isn't healthy. Look at its logs.`,
        );
      }
    },

    async planRemoval(appId, read) {
      const files = [...git.keys()].filter((file) =>
        file.startsWith(folderOf(appId)),
      );
      const found = await Promise.all(files.map(read));
      return found.flatMap((one) =>
        one ? [{ file: one.file, seen: one.version }] : [],
      );
    },

    async takeDown(appId) {
      const app = homelab.apps.find(({ id }) => id === appId);
      if (!app || homelab.down.has(appId)) return;
      reach(app.machineId);
      await wait(1500);
      homelab.down.add(appId);
      setAppState(app, "stopped");
      reportApps();
    },

    async forget(appId) {
      await wait(500);
      homelab.apps = homelab.apps.filter(({ id }) => id !== appId);
      homelab.alerts = homelab.alerts.filter((one) => one.appId !== appId);
      homelab.files.delete(appId);
      homelab.runs.delete(appId);
      homelab.undeployed.delete(appId);
      homelab.down.delete(appId);
      failed.delete(appId);
      reportApps();
      return undefined;
    },

    async foldersOf(appId) {
      await wait(200);
      return writableBy(homelab, appId);
    },

    async usersOf(machineId, path) {
      reach(machineId);
      await wait(200);
      return usersOf(machineId, path);
    },

    async fetchImages(machineId) {
      reach(machineId);
      await wait(1200);
    },

    async runFolderJob(machineId, id, job) {
      reach(machineId);
      return jobs.start(machineId, id, job);
    },

    async stopCopy(machineId, id, path) {
      reach(machineId);
      await wait(400);
      return jobs.stopCopy(machineId, id, path);
    },
  };
}
