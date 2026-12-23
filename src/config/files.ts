/** What a folder holds: the text of each file by its path, with "/" between the folders. */
export type Files = ReadonlyMap<string, string>;

/** For machines and apps. It becomes a folder, a Compose project and a name on the network. */
export const isName = (name: string) =>
  name.length <= 40 && /^[a-z0-9]+(-[a-z0-9]+)*$/.test(name);

export const nameRule =
  "Use lower case letters, digits and single dashes, 40 characters at most.";

/** The files below a folder, with paths that begin there. */
export function filesIn(files: Files, folder: string): Files {
  const start = `${folder}/`;
  return new Map(
    [...files].flatMap(([path, text]) =>
      path.startsWith(start) ? [[path.slice(start.length), text]] : [],
    ),
  );
}

/** The names of the folders at the top. */
export function foldersIn(files: Files): string[] {
  const names = [...files.keys()].flatMap((path) => {
    const end = path.indexOf("/");
    return end < 0 ? [] : [path.slice(0, end)];
  });
  return [...new Set(names)].sort();
}

/** Whether there is a file or a folder with this path. The empty path is the folder itself. */
export const has = (files: Files, path: string) =>
  path === "" ||
  files.has(path) ||
  [...files.keys()].some((one) => one.startsWith(`${path}/`));
