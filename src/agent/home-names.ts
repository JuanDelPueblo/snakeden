import { machineFile, readRepo } from "../config/check-repo.ts";
import { composeFile, settingsFile, traefikFile } from "../config/app.ts";
import type { Files } from "../config/files.ts";
import { isClosedAtHome, namesAtHome } from "../config/services.ts";
import { layoutOf } from "./apps/layout.ts";
import { networkOf } from "../config/addresses.ts";
import type { Run } from "./run.ts";

/** What the names at home come from: these files of every machine and app in the config repo. */
export async function readConfigFiles(
  run: Run,
  root: string,
  known?: { commit: string; files: Files },
): Promise<{ commit: string; files: Files } | undefined> {
  const git = async (...command: string[]) => {
    const { repo } = layoutOf(root);
    const { code, out, error } = await run(
      ["git", `--git-dir=${repo}`, ...command],
      {
        environment: {
          ...{ GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
        },
      },
    );
    if (code !== 0) throw new Error(`git ended with ${code}: ${error}`);
    return out;
  };
  const commit = await git("rev-parse", "refs/heads/main^{commit}").then(
    (out) => out.trim(),
    // There is no copy of it yet.
    () => undefined,
  );
  if (!commit) return undefined;
  if (known?.commit === commit) return known;
  const files = new Map<string, string>();
  const tree = await git("ls-tree", "-r", "-z", commit);
  for (const line of tree.split("\0")) {
    const [, id, path = ""] = /^100\d+ blob (\w+) *\t(.*)$/s.exec(line) ?? [];
    const parts = path.split("/");
    const name = parts.at(-1)!;
    const isWanted =
      (parts.length === 2 && name === machineFile) ||
      (parts.length === 3 &&
        [composeFile, settingsFile, traefikFile].includes(name));
    if (id && isWanted) files.set(path, await git("cat-file", "blob", id));
  }
  return { commit, files };
}

/**
 * Where each app at home is, by its name: the address of its machine in this network. A machine
 * elsewhere, or one without a fixed address, has none of them. `closed` has the machines whose addresses
 * open only over Tailscale, so that their names must not lead to the network at home.
 */
export function homeNames(
  files: Files,
  own: {
    machine: string;
    /** With the size of the network. */ address: string;
  },
): { names: Map<string, string>; closed: string[] } {
  const home = networkOf(own.address);
  const names = new Map<string, string>();
  const closed: string[] = [];
  for (const one of readRepo(files).machines) {
    const address =
      one.machine.network?.address ??
      (one.id === own.machine ? own.address : undefined);
    if (!address || networkOf(address) !== home) continue;
    if (isClosedAtHome(one.apps)) {
      closed.push(one.id);
      continue;
    }
    for (const name of namesAtHome(one)) {
      names.set(name, address.split("/")[0]!);
    }
  }
  return { names, closed };
}
