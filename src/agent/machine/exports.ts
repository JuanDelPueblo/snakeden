import { join } from "node:path";
import { exportClients, type Machine } from "../../config/machine.ts";
import type { Run } from "../run.ts";
import { networkOf } from "./addresses.ts";
import { type Dataset, datasetOf, gapIn } from "./datasets.ts";
import {
  header,
  isAsWanted,
  isFree,
  isOurs,
  type Paths,
  putFile,
  readOptional,
  removeFile,
} from "./files.ts";
import type { Memory } from "./memory.ts";
import { must, Service } from "./programs.ts";
import type { Findings } from "./types.ts";

/** exports(5). Everything that a client does counts as done by one user, so its own users don't matter. */
export function exportsFile(
  { exports, users, groups }: Pick<Machine, "exports" | "users" | "groups">,
  datasets: Dataset[],
  /** Folders that can't be used now. */
  broken: ReadonlyMap<string, string>,
): string {
  const lines = exports
    .filter(({ path }) => !broken.has(path))
    .flatMap((one) => {
      const { path, user, isReadOnly } = one;
      const account = users.find(({ name }) => name === user);
      const group = groups.find(({ name }) => name === account?.groups[0]);
      if (!account || !group) return [];
      const home = datasetOf(path, datasets)!.mountpoint!;
      const options = [
        ...[isReadOnly ? "ro" : "rw", "sync", "no_subtree_check", "all_squash"],
        `anonuid=${account.uid}`,
        `anongid=${group.gid}`,
        // Datasets below the folder would look like empty folders, and take files that nobody sees later.
        "crossmnt",
        // Off again as soon as the dataset is gone.
        ...(/[\s,()]/.test(home) ? [] : [`mountpoint=${home}`]),
      ];
      return exportClients(one).map(
        (client) => `"${path}" ${networkOf(client)}(${options.join(",")})\n`,
      );
    });
  return header + lines.join("");
}

export async function lookAtExports(
  machine: Machine,
  datasets: Dataset[],
  broken: ReadonlyMap<string, string>,
  run: Run,
  memory: Memory,
  paths: Paths,
): Promise<Findings> {
  const found: Findings = { changes: [], problems: [] };
  const { exports } = machine;
  const file = join(paths.etc, "exports.d/snakeden.exports");
  const before = readOptional(file);
  const isUnfinished = memory.isUnfinished("exports");
  if (exports.length === 0 && before === undefined && !isUnfinished) {
    return found;
  }
  for (const { path } of exports) {
    const problem = broken.get(path);
    if (problem)
      found.problems.push(`Sharing ${path} over NFS is off. ${problem}`);
    const gap = !problem && gapIn(path, datasets);
    if (gap)
      found.problems.push(`Not all of ${path} is shared over NFS. ${gap}`);
  }
  if (!isFree(file, paths)) {
    found.problems.push(
      `Somebody has written ${file}. Move that file away, so that SnakeDen can write it.`,
    );
    return found;
  }

  const service = new Service(run, ["nfs-server.service"], "NFS");
  const isWanted = exports.length > 0;
  const content = isWanted ? exportsFile(machine, datasets, broken) : undefined;
  const wanted = { path: file, content: content ?? "", mode: 0o644 };
  const put = (text: string | undefined) =>
    text === undefined
      ? removeFile(file)
      : putFile({ ...wanted, content: text });
  if (content === undefined || !isAsWanted(wanted) || isUnfinished) {
    const linesOf = (text = "") =>
      isOurs(text) ? text.split("\n").filter((line) => line[0] === '"') : [];
    const old = linesOf(before);
    const next = linesOf(content);
    const pathOf = (line: string) => line.split('"')[1]!;
    const placeOf = (line: string) => line.split("(")[0]!;
    const details = [
      ...next
        .filter((line) => !old.includes(line))
        .map((line) => {
          const [, client, mode] = /" ([^(]+)\((r[ow])/.exec(line) ?? [];
          const how = mode === "ro" ? ", to read only" : "";
          return `${pathOf(line)}, for ${client}${how}`;
        }),
      ...old
        .filter((line) => !next.some((one) => pathOf(one) === pathOf(line)))
        .map((line) => `${pathOf(line)} is taken away. Its files stay.`),
      ...old
        .filter(
          (line) =>
            next.some((one) => pathOf(one) === pathOf(line)) &&
            !next.some((one) => placeOf(one) === placeOf(line)),
        )
        .map((line) => {
          const client = placeOf(line).split('" ')[1];
          return `${pathOf(line)} is closed for ${client}.`;
        }),
    ];
    found.changes.push({
      title: "Change the folders for NFS",
      ...(details.length > 0 && { details }),
      exact: content,
      make: () =>
        memory.finish("exports", async () => {
          put(content);
          if (!isWanted || !(await service.isOn())) return;
          const command = ["exportfs", "-r", "-a"];
          try {
            await must(run, command, "NFS doesn't take the new folders.");
          } catch (error) {
            // There is no way to ask without trying.
            put(before);
            await run(command).catch(() => {});
            throw error;
          }
        }),
    });
  }
  if (!(isWanted ? await service.isOn() : await service.isOff())) {
    found.changes.push({
      title: isWanted ? "Turn on NFS" : "Turn off NFS",
      make: () => (isWanted ? service.turnOn() : service.turnOff()),
    });
  }
  return found;
}
