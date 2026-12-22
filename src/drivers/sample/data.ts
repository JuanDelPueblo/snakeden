import {
  type AppData,
  type DataDriver,
  type FolderFacts,
  type FolderJob,
  Problem,
} from "../../core/drivers.ts";
import type { Pool } from "../../core/types.ts";
import { readableName } from "../komodo/labels.ts";
import { home, type Homelab } from "./homelab.ts";
import type { Wait } from "./index.ts";

/** What is in a folder. `holds` names exactly this content, so that a copy can be told from another one. */
type Held = { bytes: number; holds: string };

/** The folder with the data of one app. */
export type Folder = Held & {
  machineId: string;
  path: string;
  mark?: string;
  /** Only where the storage system keeps it apart. The others are plain folders. */
  apart?: {
    id: string;
    stamp: string;
    copies: Map<string, Held>;
    /** The copies that can be read now, by the folder that shows them. */
    opened: Map<string, Held>;
  };
};

const GB = 1e9;
/** Where new apps on the home server get their data. */
const place = { id: "tank/apps", path: "/mnt/tank/apps" };

export const dataFolderOf = (machineId: string) =>
  machineId === home ? place.path : "/srv/apps";

const newContent = () => Bun.randomUUIDv7();

export function makeFolder(
  machineId: string,
  name: string,
  bytes: number,
  mark?: string,
): Folder {
  const id = `${place.id}/${name}`;
  return {
    machineId,
    path: `${dataFolderOf(machineId)}/${name}`,
    bytes,
    holds: newContent(),
    mark,
    ...(machineId === home && {
      apart: {
        id,
        stamp: Bun.randomUUIDv7(),
        copies: new Map(),
        opened: new Map(),
      },
    }),
  };
}

const isIn = (path: string, folder: string) =>
  path === folder || path.startsWith(`${folder}/`);

/** An app that starts writes something. A new one takes up some space for the first time. */
export function writeData(
  homelab: Homelab,
  machineId: string,
  folders: string[],
) {
  for (const folder of homelab.folders) {
    if (folder.machineId !== machineId) continue;
    if (!folders.some((path) => isIn(path, folder.path))) continue;
    folder.bytes = folder.bytes === 0 ? 0.4 * GB : folder.bytes + 0.01 * GB;
    folder.holds = newContent();
  }
  homelab.dataChanged();
}

function freeOn(homelab: Homelab, machineId: string): number {
  const pool = homelab.pools.find(({ name }) => name === "tank");
  const disk = homelab.machines.find(({ id }) => id === machineId)?.disks?.[0];
  const usage = (machineId === home && pool?.usage) || disk?.usage;
  return usage ? usage.totalBytes - usage.usedBytes : 0;
}

/**
 * Work on files, with the same checks that a real job makes. `usersOf` names what has a folder open, as
 * in `AppInstalls`.
 */
export function folderJobs(
  homelab: Homelab,
  wait: Wait,
  usersOf: (machineId: string, path: string) => string[],
) {
  /** The last job of each folder. One that failed can be tried again with the same id. */
  const jobs = new Map<
    string,
    { id: string; isRunning: boolean; facts: Promise<FolderFacts> }
  >();

  return { start, stopCopy };

  /** A copy takes the place of the present files at its very end, so one that failed changed nothing. */
  function stopCopy(machineId: string, id: string, path: string) {
    const last = jobs.get(`${machineId}:${path}`);
    if (last?.id !== id) return "untouched";
    if (last.isRunning) {
      throw new Problem(
        "Its data is still being put back. Try again when that's done.",
        409,
      );
    }
    return "replaced";
  }

  function start(
    machineId: string,
    id: string,
    job: FolderJob,
  ): Promise<FolderFacts> {
    const key = `${machineId}:${job.path}`;
    const last = jobs.get(key);
    if (last?.id === id) return last.facts;
    if (last?.isRunning) {
      throw new Problem(
        "Something else is still working on these files. Try again when it's done.",
        409,
      );
    }
    const started = { id, isRunning: true, facts: run(machineId, job) };
    jobs.set(key, started);
    started.facts.then(
      () => (started.isRunning = false),
      () => jobs.delete(key),
    );
    return started.facts;
  }

  async function run(machineId: string, job: FolderJob): Promise<FolderFacts> {
    const { kind, path } = job;
    const [user] =
      kind === "copy-back" || kind === "delete" ? usersOf(machineId, path) : [];
    if (user) {
      throw new Problem(`${user} still uses these files. Stop it first.`, 409);
    }
    await wait(kind === "copy-back" ? 2500 : 700);
    const freeBytes = freeOn(homelab, machineId);
    const folder = homelab.folders.find(
      (one) => one.machineId === machineId && one.path === path,
    );
    const facts = (usedBytes: number) => ({ usedBytes, freeBytes });
    const gone = () =>
      new Problem(`The folder ${path} isn't there anymore.`, 404);

    switch (kind) {
      case "make": {
        if (!folder) {
          const made = { machineId, path, bytes: 0, holds: newContent() };
          homelab.folders.push({ ...made, mark: job.mark });
          return facts(0);
        }
        const isFree = folder.mark === undefined && folder.bytes === 0;
        if (!isFree && folder.mark !== job.mark) {
          throw new Problem(
            `The folder ${path} has something else in it already. Choose another name.`,
            409,
          );
        }
        folder.mark = job.mark;
        return facts(folder.bytes);
      }
      case "measure":
        if (!folder) throw gone();
        return facts(folder.bytes);
      case "copy-back": {
        const from = homelab.folders
          .flatMap(({ apart }) => [...(apart?.opened ?? [])])
          .find(([where]) => where === job.from)?.[1];
        if (!folder || !from) throw gone();
        if (from.bytes > freeBytes) {
          throw new Problem("There isn't enough free space for a copy.", 409);
        }
        Object.assign(folder, from);
        homelab.dataChanged();
        return facts(folder.bytes);
      }
      case "delete":
        if (!folder) return facts(0);
        if (folder.mark !== job.mark || folder.apart) {
          throw new Problem(
            `The folder ${path} isn't the one that was made for this app, so it wasn't deleted.`,
            409,
          );
        }
        homelab.folders = homelab.folders.filter((one) => one !== folder);
        return facts(0);
    }
  }
}

/** The pools with the data of the apps that were installed here. */
export function poolsWithData({ pools, folders }: Homelab): Pool[] {
  const made = folders
    .filter(({ apart, mark, bytes }) => apart && mark && bytes > 0)
    .map(({ path, bytes }) => {
      const name = path.split("/").at(-1)!;
      return { label: readableName(name), bytes, appId: `${home}/${name}` };
    });
  return pools.map((pool) =>
    pool.name === "tank"
      ? {
          ...pool,
          contents: [...pool.contents, ...made].sort(
            (a, b) => b.bytes - a.bytes,
          ),
        }
      : pool,
  );
}

/** What the storage system of the home server does for the data of apps. */
export function dataMethods(
  homelab: Homelab,
  wait: Wait,
): Omit<DataDriver, "id" | "name" | "run"> {
  const named = (id: string) =>
    homelab.folders.find(({ apart }) => apart?.id === id);
  /** Undefined when it's gone. Data that was made anew under the same name is refused. */
  function find({ id, stamp }: AppData) {
    const folder = named(id);
    if (!folder?.apart) return undefined;
    if (folder.apart.stamp !== stamp) {
      throw new Problem(
        "This isn't the data that belonged to the app before. Nothing was changed.",
        409,
      );
    }
    return { folder, ...folder.apart };
  }
  function need(data: AppData) {
    const found = find(data);
    if (found) return found;
    throw new Problem("The data of this app isn't there anymore.", 404);
  }
  const dataOf = ({ apart, path }: Folder): AppData => ({
    id: apart!.id,
    stamp: apart!.stamp,
    path,
  });
  const shownAt = (folder: Folder, name: string) => `${folder.path}-${name}`;

  return {
    dataOf: home,

    async dataPlaces() {
      await wait(200);
      return [{ ...place, freeBytes: freeOn(homelab, home) }];
    },

    async makeData(where, name, mark) {
      await wait(800);
      if (where !== place.id) {
        throw new Problem("This place for data isn't there anymore.", 404);
      }
      const known = named(`${place.id}/${name}`);
      if (known && known.mark !== mark) {
        throw new Problem(
          `There is other data with the name ${name} already. Choose another name.`,
          409,
        );
      }
      if (known) return dataOf(known);
      const folder = makeFolder(home, name, 0, mark);
      homelab.folders.push(folder);
      return dataOf(folder);
    },

    async findData(name, folders) {
      await wait(200);
      const found = named(`${place.id}/${name}`);
      return found && folders.some((one) => isIn(one, found.path))
        ? dataOf(found)
        : undefined;
    },

    async measureData(data) {
      await wait(200);
      const found = find(data);
      return (
        found && {
          usedBytes: found.folder.bytes,
          freeBytes: freeOn(homelab, home),
        }
      );
    },

    async deleteData(data, mark) {
      await wait(1200);
      const found = find(data);
      if (!found) return;
      if (found.folder.mark !== mark || found.opened.size > 0) {
        throw new Problem(
          "This data isn't what was made for the app, so it wasn't deleted.",
          409,
        );
      }
      homelab.folders = homelab.folders.filter((one) => one !== found.folder);
      homelab.dataChanged();
    },

    async takeSnapshot(data, name) {
      await wait(500);
      const { folder, copies } = need(data);
      if (copies.has(name)) return;
      copies.set(name, { bytes: folder.bytes, holds: folder.holds });
    },

    async hasSnapshot(data, name) {
      await wait(200);
      return find(data)?.copies.has(name) ?? false;
    },

    async openSnapshot(data, name) {
      await wait(500);
      const { folder, copies, opened } = need(data);
      const copy = copies.get(name);
      if (!copy) {
        throw new Problem("The older data isn't there anymore.", 404);
      }
      opened.set(shownAt(folder, name), copy);
      return shownAt(folder, name);
    },

    async closeSnapshot(data, name) {
      await wait(300);
      const found = find(data);
      found?.opened.delete(shownAt(found.folder, name));
    },

    async deleteSnapshot(data, name) {
      await wait(300);
      const found = find(data);
      if (found?.opened.has(shownAt(found.folder, name))) {
        throw new Problem("This older data is still in use.", 409);
      }
      found?.copies.delete(name);
    },
  };
}
