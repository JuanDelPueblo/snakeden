import { posix } from "node:path";
import { type AppInstalls, Problem } from "../../../core/drivers.ts";
import type { LiveState } from "../../../core/state.ts";
import type { App } from "../../../core/types.ts";
import type { Records } from "./records.ts";

/** One spelling for each folder. */
export const cleanPath = (path: string): string =>
  posix
    .normalize(path)
    .replace(/(?<=.)\/+$/, "")
    .replace(/^\/+/, "/");

export const isBelow = (path: string, folder: string): boolean =>
  `${path}/`.startsWith(folder.endsWith("/") ? folder : `${folder}/`);

const overlap = (a: string, b: string) => isBelow(a, b) || isBelow(b, a);

/** The name of what else the den has made with its data inside, around or in this folder. */
export function findRecordedIn(
  records: Records,
  machineId: string,
  path: string,
  ownId: string,
): string | undefined {
  return records
    .all()
    .find(
      ({ id, machineId: other, made }) =>
        id !== ownId &&
        other === machineId &&
        made?.data &&
        overlap(cleanPath(made.data.path), cleanPath(path)),
    )?.title;
}

/** The name of another app that writes to this folder, to one in it or to one around it. */
export async function findAppIn(
  state: LiveState,
  installs: AppInstalls,
  machineId: string,
  path: string,
  ownId: string,
): Promise<string | undefined> {
  const others = state
    .read()
    .apps.filter((app) => app.machineId === machineId && app.id !== ownId);
  const all = await Promise.all(
    others.map(async (app) => {
      const { folders } = await installs.foldersOf(app.id);
      return folders.map((one) => ({ app, folder: cleanPath(one) }));
    }),
  );
  const known = all.flat();
  // A tool for backups opens the folder with all apps in it, and that makes none of them its own.
  const isShared = ({ app, folder }: (typeof known)[number]) =>
    folder.split("/").length <= 2 ||
    known.some(
      (one) =>
        one.app !== app && one.folder !== folder && isBelow(one.folder, folder),
    );
  const clean = cleanPath(path);
  return known.find(
    (one) =>
      isBelow(one.folder, clean) ||
      (isBelow(clean, one.folder) && !isShared(one)),
  )?.app.name;
}

/** Throws when this folder isn't only that of one app. Asked right before its files are replaced or deleted. */
export async function refuseOverlap(
  { state, records }: { state: LiveState; records: Records },
  installs: AppInstalls,
  { machineId, path, id }: { machineId: string; path: string; id: string },
): Promise<void> {
  const other =
    findRecordedIn(records, machineId, path, id) ??
    (await findAppIn(state, installs, machineId, path, id));
  if (!other) return;
  throw new Problem(
    `${other} has its files in ${path} or around it too, so nothing there was changed.`,
    409,
  );
}

/** What else has the folder of an app open. */
export async function findOtherUsers(
  installs: AppInstalls,
  app: Pick<App, "id" | "machineId" | "name">,
  path: string,
): Promise<string[]> {
  const own = [app.id, app.name, app.id.slice(app.id.indexOf("/") + 1)];
  const users = await installs.usersOf(app.machineId, path, app.id);
  return users.filter((name) => !own.includes(name));
}
