import { normalize } from "node:path/posix";
import type { Types } from "komodo_client";
import { Problem } from "../../core/drivers.ts";
import { dockerSilent } from "./alerts.ts";
import {
  type Client,
  isMissing,
  QuotedProblem,
  requestProblem,
} from "./api.ts";
import type { KnownApp } from "./apps.ts";
import { helperPrefix, isInside, type JobServer } from "./jobs.ts";
import { inTurns } from "./read.ts";

type Container = Types.Container;

export const isHelper = (name = "") => name.startsWith(helperPrefix);

export const projectOf = ({ Config }: Container): string | undefined =>
  Config?.Labels?.["com.docker.compose.project"];
export const nameIn = ({ Name = "" }: Container): string =>
  Name.replace(/^\//, "");

const projectNameOf = ({ name, config, info }: Types.Stack) =>
  info?.deployed_project_name || config?.project_name || name;

/** Asks for the list first, because Komodo 2.3 calls a missing entry a failure of its own. */
export async function findStackIn(
  client: Client,
  name: string,
): Promise<Types.Stack | undefined> {
  try {
    const stacks = await client.read("ListStacks", { limit: 0 });
    return stacks.some((stack) => stack.name === name)
      ? await client.read("GetStack", { stack: name })
      : undefined;
  } catch (error) {
    throw requestProblem(error);
  }
}

/** Tells which files the containers of a machine use. Not being able to tell is always a `Problem`. */
export function containerLooks(
  client: Client,
  /** Refuses a machine that Komodo can't reach now. */
  reach: (machineId: string) => Promise<JobServer>,
  knownApps: () => KnownApp[],
  /** Which of the paths lead to the folder or into it. Only the machine itself knows its links. */
  findUsers: (
    server: JobServer,
    path: string,
    sources: string[],
  ) => Promise<string[]>,
) {
  const findApp = (id: string) => knownApps().find((app) => app.id === id);

  /** All containers of a machine. One that can't be looked at is a problem. */
  async function inspectAll(server: JobServer): Promise<Container[]> {
    const inspect = (container: string) =>
      client.read("InspectContainer", { server: server.id, container });
    const list = await client
      .read("ListContainers", { server: server.id })
      .catch((error: unknown) => {
        throw requestProblem(error);
      });
    const found: Container[] = [];
    await inTurns(list, async ({ name }) => {
      try {
        found.push(await inspect(name));
      } catch (error) {
        // It can be gone since Komodo made the list.
        if (isMissing(error)) return;
        throw requestProblem(
          error,
          `Komodo can't look at ${name}, so nobody knows which files and networks it uses.`,
        );
      }
    });
    // Komodo has an empty list too when the machine or its Docker has just gone away.
    await reach(server.machineId);
    if (list.length === 0) {
      await inspect("snakeden").catch((error: unknown) => {
        if (isMissing(error)) return;
        const problem = requestProblem(error);
        throw problem instanceof QuotedProblem
          ? new Problem(dockerSilent("").text, 409, { cause: error })
          : problem;
      });
    }
    return found;
  }

  /** The looks that go on now, by machine. Someone who asks about every app at once shares one. */
  const looks = new Map<string, Promise<Container[]>>();
  function inspectTogether(server: JobServer) {
    const known =
      looks.get(server.id) ??
      inspectAll(server).finally(() => looks.delete(server.id));
    looks.set(server.id, known);
    return known;
  }

  /** The folder behind a place that Docker manages, when someone made it from a folder. */
  async function folderBehind(server: string, volume: string) {
    try {
      const { Options } = await client.read("InspectVolume", {
        server,
        volume,
      });
      const isFolder = /(^|,)r?bind(,|$)/.test(Options?.o ?? "");
      return isFolder ? Options?.device : undefined;
    } catch (error) {
      if (isMissing(error)) return undefined;
      throw requestProblem(
        error,
        "Komodo can't tell where Docker keeps the files of an app.",
      );
    }
  }

  /** What Komodo calls an app. One that isn't there yet, or not anymore, has the name from Git. */
  function komodoNameOf(appId: string) {
    const [, machineId = "", name = ""] = /^([^/]*)\/(.*)$/s.exec(appId) ?? [];
    const app = findApp(appId);
    if (app && app.source !== "stack") {
      throw new Problem(`${app.name} isn't made from files in Git.`, 409);
    }
    return { machineId, name: app?.komodoName ?? name };
  }

  /** Tells the containers of an app from others, also for one that isn't made from files in Git. */
  async function partsFilter(appId: string) {
    const app = findApp(appId);
    const names = new Set(app?.containers.map(({ name }) => name));
    let project: string | undefined;
    if (app?.source === "outside") project = app.komodoName;
    if (!app || app.source === "stack") {
      const { name } = komodoNameOf(appId);
      const stack = await findStackIn(client, name);
      project = stack ? projectNameOf(stack) : name;
    }
    return (one: Container) =>
      names.has(nameIn(one)) ||
      (project !== undefined && projectOf(one) === project);
  }

  /** What an app without containers writes to when it's there. */
  async function lastPlaces(appId: string) {
    const app = findApp(appId);
    if (app?.source === "deployment") {
      const { config } = await client
        .read("GetDeployment", { deployment: app.komodoName })
        .catch((error: unknown) => {
          throw requestProblem(error);
        });
      const volumes = (config?.volumes ?? "")
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.includes(":"));
      return placesInConfig(JSON.stringify({ services: { app: { volumes } } }));
    }
    const stack = await findStackIn(client, komodoNameOf(appId).name);
    if (!stack) throw new Problem("This app doesn't exist anymore.", 404);
    const { info, config } = stack;
    // Komodo sends null for one that never started, whatever its types say.
    const last = placesInConfig(info?.deployed_config ?? undefined);
    if (last) return last;
    // It never ran, so it has no files yet. These are the ones that it would get.
    const texts = [
      ...(info?.remote_contents ?? []).map(({ contents }) => contents),
      config?.file_contents ?? "",
    ];
    const places = texts.flatMap((text) => placesInConfig(text) ?? []);
    return {
      folders: places.flatMap(({ folders }) => folders),
      managed: places.flatMap(({ managed }) => managed),
    };
  }

  return {
    inspectAll,
    komodoNameOf,

    /** The containers of an app, running or not. */
    async partsOf(server: JobServer, stack: Types.Stack): Promise<Container[]> {
      const project = projectNameOf(stack);
      const containers = await inspectAll(server);
      return containers.filter((one) => projectOf(one) === project);
    },

    async usersOf(
      server: JobServer,
      path: string,
      exceptAppId?: string,
    ): Promise<string[]> {
      const isExcepted = exceptAppId
        ? await partsFilter(exceptAppId)
        : () => false;
      // Komodo's list of containers can be 15 seconds old, but making the job that follows links renews it.
      for (let tries = 0; tries < 3; tries++) {
        const containers = await inspectAll(server);
        const users = await usersAmong(containers, server, path, isExcepted);
        const known = new Set(containers.map(({ Id }) => Id));
        const now = await client
          .read("ListContainers", { server: server.id })
          .catch((error: unknown) => {
            throw requestProblem(error);
          });
        if (now.every(({ id, name }) => known.has(id) || isHelper(name))) {
          return users;
        }
      }
      throw new Problem(
        `Something keeps starting new apps, so nobody can tell what uses ${path}. Try again.`,
        409,
      );
    },

    async foldersOf(
      server: JobServer,
      appId: string,
    ): Promise<{ folders: string[]; managed: string[] }> {
      const isOwn = await partsFilter(appId);
      const parts = (await inspectTogether(server)).filter(isOwn);
      const folders: string[] = [];
      const managed: string[] = [];
      for (const { Type, Source, Name, RW } of parts.flatMap(
        ({ Mounts = [] }) => Mounts,
      )) {
        if (RW === false) continue;
        if (Type === "bind" && Source) folders.push(Source);
        if (Type !== "volume" || !Name) continue;
        const folder = await folderBehind(server.id, Name);
        if (folder) folders.push(folder);
        else managed.push(Name);
      }
      if (parts.length === 0) {
        const last = await lastPlaces(appId);
        folders.push(...(last?.folders ?? []));
        managed.push(...(last?.managed ?? []));
      }
      return {
        folders: [...new Set(folders)].sort(),
        managed: [...new Set(managed)].sort(),
      };
    },
  };

  /** The names of those containers that have the folder or one below it open. */
  async function usersAmong(
    containers: Container[],
    server: JobServer,
    path: string,
    isExcepted: (one: Container) => boolean,
  ): Promise<string[]> {
    const opened = new Map<string, Set<string>>();
    const behind = new Map<string, string | undefined>();
    for (const container of containers) {
      const name = nameIn(container);
      const isOwn = isHelper(projectOf(container)) || isHelper(name);
      if (isOwn || isExcepted(container)) continue;
      const folders = new Set<string>();
      for (const { Type, Name, Source } of container.Mounts ?? []) {
        let folder = Source;
        if (Type === "volume" && Name) {
          if (!behind.has(Name)) {
            behind.set(Name, await folderBehind(server.id, Name));
          }
          folder = behind.get(Name);
        }
        if (!folder) continue;
        if (!folder.startsWith("/")) {
          throw new Problem(
            `Nobody can tell which folder ${name} uses, because Docker only calls it ${folder}.`,
            409,
          );
        }
        folders.add(folder);
      }
      opened.set(name, folders);
    }
    const wanted = normalize(path);
    const isPlainly = (folder: string) => isInside(normalize(folder), wanted);
    // One folder is enough to count, so only the others have to be looked at.
    const open = [...opened.values()].filter(
      (folders) => ![...folders].some(isPlainly),
    );
    const unclear = [...new Set(open.flatMap((folders) => [...folders]))];
    const linked = new Set(await findUsers(server, wanted, unclear));
    const users = [...opened]
      .filter(([, folders]) =>
        [...folders].some((one) => isPlainly(one) || linked.has(one)),
      )
      .map(([name]) => {
        const app = knownApps().find(
          (one) =>
            one.machineId === server.machineId &&
            one.containers.some((own) => own.name === name),
        );
        return app?.name ?? name;
      });
    return [...new Set(users)].sort();
  }
}

/** The folders that the parts of each project write to. */
export function foldersByProject(containers: Container[]) {
  return containers.flatMap((one) => {
    const name = projectOf(one);
    if (!name || isHelper(name)) return [];
    const folders = (one.Mounts ?? []).flatMap(({ Type, Source, RW }) =>
      Type === "bind" && RW !== false && Source ? [Source] : [],
    );
    return [{ name, folders }];
  });
}

/** What the parts of an app write to, as its Compose file says it. */
export function placesInConfig(config: string | undefined) {
  type Volume = { type?: string; source?: string; read_only?: boolean };
  type Config = {
    services?: Record<string, { volumes?: (Volume | string)[] } | null>;
    volumes?: Record<string, { name?: string } | null>;
  } | null;
  if (!config) return undefined;
  let file: Config;
  try {
    file = Bun.YAML.parse(config) as Config;
  } catch {
    return undefined;
  }
  const read = (volume: Volume | string): Volume => {
    if (typeof volume !== "string") return volume;
    const [source = "", target, options = ""] = volume.split(":");
    // Only Komodo's own copy of the file has the whole path of these.
    const isOpen = target === undefined || /^[.~]|\$/.test(source);
    return {
      type: isOpen ? "" : source.startsWith("/") ? "bind" : "volume",
      source,
      read_only: options.split(",").includes("ro"),
    };
  };
  const volumes = Object.values(file?.services ?? {})
    .flatMap((service) => service?.volumes ?? [])
    .map(read)
    .filter(({ read_only }) => !read_only);
  const sourcesOf = (kind: string) =>
    volumes.flatMap(({ type, source }) =>
      type === kind && source ? [source] : [],
    );
  return {
    folders: sourcesOf("bind"),
    managed: sourcesOf("volume").map(
      (name) => file?.volumes?.[name]?.name ?? name,
    ),
  };
}
