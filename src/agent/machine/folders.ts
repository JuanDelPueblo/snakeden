import type { Machine } from "../../config/machine.ts";
import type { Run } from "../run.ts";
import { missingFolder } from "./datasets.ts";
import type { Paths } from "./files.ts";
import { must } from "./programs.ts";
import type { Findings } from "./types.ts";

/**
 * Makes the folders of new shares. One only counts as missing when the pool that it belongs to is open, so
 * a new one can't hide it. A person has to agree, because a folder that was there before may have held much.
 */
export function lookAtFolders(
  { shares, exports, users, groups }: Machine,
  broken: ReadonlyMap<string, string>,
  run: Run,
  { mnt }: Pick<Paths, "mnt">,
): Findings {
  const found: Findings = { changes: [], problems: [] };
  const wanted = new Map<string, string | undefined>([
    ...exports.map(({ path, user }) => [path, user] as const),
    ...shares.map(({ path, users }) => [path, users[0]] as const),
  ]);
  for (const [path, name] of wanted) {
    if (broken.get(path) !== missingFolder(path)) continue;
    const user = users.find((one) => one.name === name);
    const group = groups.find((one) => one.name === user?.groups[0]);
    found.changes.push({
      title: `Make the folder ${path}`,
      ...(user && { details: [`The folder belongs to ${user.name}.`] }),
      needsPerson: true,
      make: async () => {
        await must(
          run,
          [
            // What somebody puts into it belongs to the group too, so that all of them can use it.
            ...["install", "--directory", "--mode=2775"],
            ...[`--owner=${user?.uid ?? 0}`, `--group=${group?.gid ?? 0}`],
            ...["--", mnt + path.slice("/mnt".length)],
          ],
          `Couldn't make the folder ${path}.`,
        );
      },
    });
  }
  return found;
}
