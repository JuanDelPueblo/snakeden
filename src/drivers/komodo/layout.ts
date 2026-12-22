import { basename, dirname, join } from "node:path/posix";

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
      sync.files.flatMap(({ path }) => {
        if (dirname(dirname(path)) !== (layout.parent || ".")) return [];
        const file = basename(path);
        return file === `${basename(dirname(path))}.toml` ? "<app>.toml" : file;
      }),
    );
    const file = (usual ?? "komodo.toml").replace("<app>", name);
    return { file: join(folder, file) };
  }
  if (folders.length > 0) return { file: join(folders[0]!, `${name}.toml`) };
  const files = sync.resourcePath.filter(isFile).map(plain);
  return files.length > 0 ? { shared: files } : undefined;
}

/** The name of what the den makes itself when Komodo reads its config from nowhere. */
export const ownSync = "snakeden-apps";

/**
 * Chooses what reads the declaration of a new app. `countIn` tells how many of the machine's apps a file
 * declares. With `missing`, the den has to make its own one, or only let it read one more folder.
 */
export function chooseSync(
  syncs: SyncPlace[],
  layout: Layout,
  countIn: (text: string) => number,
): SyncPlace & { missing?: "folder" | "all" } {
  const [best] = syncs
    .filter(({ id, branch }) => id !== ownSync && branch === layout.branch)
    .flatMap((sync) => {
      const place = placeDeclaration(sync, layout, "app");
      const count = sync.files.reduce(
        (sum, { text }) => sum + countIn(text),
        0,
      );
      return place ? { sync, count, isFile: Number("file" in place) } : [];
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
        // The root of the machine is no place for the data of apps.
        return at > 1 ? [parts.slice(0, at).join("/")] : [];
      });
      return [...new Set(parents)];
    }),
  );
}
