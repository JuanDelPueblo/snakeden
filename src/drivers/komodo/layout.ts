import { basename, dirname, join } from "node:path/posix";
import { declaredApps } from "./declaration.ts";
import { isDataFolder } from "./jobs.ts";

/** Where an app takes its files from, in the words of a `[stack.config]`. */
export type Source =
  | { linked_repo: string }
  | {
      git_provider?: string;
      git_https?: false;
      git_account?: string;
      repo: string;
      branch: string;
    };

/** An app that is made from files in the repository. */
export type Neighbour = {
  /** What Komodo calls it. */
  name: string;
  /** The paths of its Compose files in the repository. */
  paths: string[];
  branch: string;
  source: Source;
};

/** Where the files of the apps on one machine are. */
export type Layout = {
  /** The folder that has one folder for each app. Empty for the repository itself. */
  parent: string;
  fileName: string;
  branch: string;
  source: Source;
};

/** The value that occurs most often, and the first one of several. */
export function mostCommon<T>(values: T[]): T | undefined {
  const counts = new Map<string, { value: T; count: number }>();
  for (const value of values) {
    const key = JSON.stringify(value);
    const { count } = counts.get(key) ?? { count: 0 };
    counts.set(key, { value, count: count + 1 });
  }
  return [...counts.values()].sort((a, b) => b.count - a.count)[0]?.value;
}

/** Undefined when these apps don't have a folder each. */
export function findLayout(neighbours: Neighbour[]): Layout | undefined {
  const all = neighbours.flatMap((one) => {
    const [first] = one.paths;
    const folder = first ? dirname(first) : ".";
    if (!first || folder === ".") return [];
    const own = basename(folder).toLowerCase();
    const name = one.name.toLowerCase();
    return {
      ...one,
      folder,
      parent: folder.includes("/") ? dirname(folder) : "",
      fileName: basename(first),
      // On another machine, the same app often has the name of the machine around its own.
      isNamed:
        name === own || name.startsWith(`${own}-`) || name.endsWith(`-${own}`),
    };
  });
  const folders = new Set(all.map(({ folder }) => folder));
  const isClear = (parent: string) => {
    const own = all.filter((one) => one.parent === parent);
    return (
      own.some(({ isNamed }) => isNamed) ||
      folders.size === 1 ||
      new Set(own.map(({ folder }) => folder)).size > 1
    );
  };
  // Two apps in one folder count once, or a folder inside of an app could win.
  const parents = [
    ...new Map(all.map((one) => [one.folder, one.parent])).values(),
  ].filter(isClear);
  const parent = mostCommon(parents);
  if (parent === undefined) return undefined;
  const own = all.filter((one) => one.parent === parent);
  const origin = mostCommon(
    own.map(({ branch, source }) => ({ branch, source })),
  )!;
  return {
    parent,
    fileName: mostCommon(own.map(({ fileName }) => fileName))!,
    ...origin,
  };
}

/** An app is in the folder of its machine, which has one of these names. */
type Named = { id: string; komodoServer: string };

/**
 * The layout for a machine that has no app in the repository yet. It exists only when all other machines
 * agree: each has a folder with its own name, and those are next to each other.
 */
export function findFirstLayout(
  machine: Named,
  others: { machine: Named; apps: Neighbour[] }[],
): Layout | undefined {
  const known = others.flatMap(({ machine: own, apps }) => {
    const layout = findLayout(apps);
    return layout ? [{ own, layout }] : [];
  });
  const [first] = known;
  if (!first) return undefined;
  const above = dirname(first.layout.parent);
  const key = (["id", "komodoServer"] as const).find((one) =>
    known.every(
      ({ own, layout: { parent } }) =>
        basename(parent) === own[one] && dirname(parent) === above,
    ),
  );
  if (!key) return undefined;
  const parent = join(above, machine[key]);
  const isTaken = others
    .flatMap(({ apps }) => apps)
    .some(({ paths }) => paths.some((path) => dirname(path) === parent));
  if (isTaken) return undefined;
  const usual = mostCommon(
    known.map(({ layout: { parent: _, ...rest } }) => rest),
  )!;
  return { ...usual, parent };
}

/**
 * The layout for an app whose Compose file has its place already. The other apps may have moved since.
 * Undefined when they come from another branch, because one commit can't have both.
 */
export function layoutAt(
  layout: Layout,
  composeFile: string,
): Layout | undefined {
  const [, branch, path = ""] = /@([^:]*):(.*)$/s.exec(composeFile) ?? [];
  if (branch !== layout.branch) return undefined;
  const parent = dirname(dirname(path));
  return {
    ...layout,
    parent: parent === "." ? "" : parent,
    fileName: basename(path),
  };
}

/** What Komodo reads its config from. */
export type SyncPlace = {
  id: string;
  branch: string;
  /** The folders and the single files that it reads, as Komodo has them. */
  resourcePath: string[];
  tags: string[];
  /** Every file that it has read, with the path in the repository. */
  files: { path: string; text: string }[];
};

const isFile = (path: string) => path.endsWith(".toml");
const plain = (path: string) => join(path).replace(/^\.?\/?|\/$/g, "");
const isIn = (path: string, folder: string) =>
  folder === "" || `${path}/`.startsWith(`${folder}/`);

/** The single files that Komodo reads by their names, so it complains when one of them is gone. */
export const namedFiles = ({ resourcePath }: SyncPlace): string[] =>
  resourcePath.filter(isFile).map(plain);

/** Where the declaration of a new app goes: a file of its own, or the end of one that is there. */
export type DeclarationPlace = { file: string } | { shared: string[] };

/** Undefined when Komodo reads nothing there at all. */
export function placeDeclaration(
  sync: SyncPlace,
  layout: Layout,
  name: string,
): DeclarationPlace | undefined {
  const folder = join(layout.parent, name);
  const folders = sync.resourcePath.filter((path) => !isFile(path)).map(plain);
  if (folders.some((one) => isIn(folder, one))) {
    // The others may have a name of their own for this file.
    const usual = mostCommon(
      sync.files.flatMap(({ path, text }) => {
        if (dirname(dirname(path)) !== (layout.parent || ".")) return [];
        // The den's list of machines can be next to them.
        if (declaredApps(text).length === 0) return [];
        const file = basename(path);
        return file === `${basename(dirname(path))}.toml` ? "<app>.toml" : file;
      }),
    );
    const file = (usual ?? "komodo.toml").replace("<app>", name);
    return { file: join(folder, file) };
  }
  if (folders.length > 0) return { file: join(folders[0]!, `${name}.toml`) };
  const files = namedFiles(sync);
  return files.length > 0 ? { shared: files } : undefined;
}

/** The name of what the den makes itself when Komodo reads its config from nowhere. */
export const ownSync = "snakeden-apps";

/**
 * Chooses what reads the declaration of a new app. `countIn` tells how many of the machine's apps a file
 * declares. With `missing`, the den has to make its own one, or only let it read one more folder. A
 * declaration never goes into one of the folders in `foreign`, which belong to other machines.
 */
export function chooseSync(
  syncs: SyncPlace[],
  layout: Layout,
  countIn: (text: string) => number,
  foreign: string[] = [],
): SyncPlace & { missing?: "folder" | "all" } {
  const [best] = syncs
    .filter(({ id, branch }) => id !== ownSync && branch === layout.branch)
    .flatMap((sync) => {
      const place = placeDeclaration(sync, layout, "app");
      const count = sync.files.reduce(
        (sum, { text }) => sum + countIn(text),
        0,
      );
      const isForeign =
        place !== undefined &&
        "file" in place &&
        foreign.some((folder) => isIn(place.file, folder));
      return place && !isForeign
        ? { sync, count, isFile: Number("file" in place) }
        : [];
    })
    .sort((a, b) => b.count - a.count || b.isFile - a.isFile);
  if (best) return best.sync;
  const folder = layout.parent || ".";
  const own = syncs.find(
    ({ id, branch }) => id === ownSync && branch === layout.branch,
  );
  if (own?.resourcePath.some((path) => isIn(plain(folder), plain(path)))) {
    return own;
  }
  return {
    id: ownSync,
    branch: layout.branch,
    tags: [],
    files: [],
    ...own,
    resourcePath: [...(own?.resourcePath ?? []), folder],
    missing: own ? "folder" : "all",
  };
}

/** A config that deletes from Komodo what it doesn't have itself. */
export type RemovingSync = {
  id: string;
  /** It only deletes what has all of these. */
  tags: string[];
  isDeleting: boolean;
  isManaged: boolean;
  /** What it reads, when that comes from the repository of the apps. */
  place?: SyncPlace;
};

/** Why a new app that `chosen` reads wouldn't last, because another config deletes it again. */
export function removalProblem(
  syncs: RemovingSync[],
  chosen: SyncPlace,
  layout: Layout,
): string | undefined {
  const declared = placeDeclaration(chosen, layout, "app");
  if (!declared) return undefined;
  const paths = "file" in declared ? [declared.file] : declared.shared;
  const reads = ({ branch, resourcePath }: SyncPlace) =>
    branch === layout.branch &&
    paths.every((path) =>
      resourcePath.some((one) =>
        isFile(one) ? plain(one) === path : isIn(path, plain(one)),
      ),
    );
  const other = syncs.find(
    ({ id, tags, isDeleting, isManaged, place }) =>
      id !== chosen.id &&
      (isDeleting || isManaged) &&
      tags.every((tag) => chosen.tags.includes(tag)) &&
      !(place && reads(place)),
  );
  if (!other) return undefined;
  const switches = [
    other.isManaged && "Managed",
    other.isDeleting && "Delete Unmatched Resources",
  ].filter(Boolean);
  return `The config "${other.id}" in Komodo deletes every app that isn't in its own files, so it would delete a new one. Open it in Komodo and turn off ${switches.join(" and ")}, or choose a tag under Match Tags that only its own apps have.`;
}

/**
 * The folder in which most apps have a folder with their own name. `folders` are the ones that an app
 * writes to.
 */
export function findDataFolder(
  apps: { name: string; folders: string[] }[],
): string | undefined {
  return mostCommon(
    apps.flatMap(({ name, folders }) => {
      const parents = folders.flatMap((path) => {
        const parts = path.replace(/\/+$/, "").split("/");
        const at = parts.lastIndexOf(name);
        // The root of the machine is no place for the data of apps, and neither is /etc with Komodo's files.
        const own = parts.slice(0, at + 1).join("/");
        return at > 1 && isDataFolder(own) ? [dirname(own)] : [];
      });
      return [...new Set(parents)];
    }),
  );
}
