import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportClients, type Machine } from "../../config/machine.ts";
import { portText } from "../../config/ports.ts";
import type { Queue } from "../apps/queue.ts";
import type { Run } from "../run.ts";
import { isVersion6, networkOf } from "../../config/addresses.ts";
import {
  header,
  inOneLine,
  isAsWanted,
  isOurs,
  type Paths,
  putFile,
  readOptional,
  removeFile,
} from "./files.ts";
import type { Memory } from "./memory.ts";
import { must } from "./programs.ts";
import { clientsOf } from "./shares.ts";
import type { Findings } from "./types.ts";

/** What shares and exports open for their clients. */
export function openShares(
  machine: Pick<Machine, "shares" | "exports" | "network">,
) {
  const forShares = new Set(
    machine.shares.flatMap((share) => clientsOf(share, machine)),
  );
  const forExports = new Set(
    machine.exports.flatMap(exportClients).map(networkOf),
  );
  return [
    ...[...forShares].map((client) => ({
      rule: `${from(client)} tcp dport 445`,
      text: `445/tcp, the shares, for ${client}`,
    })),
    ...[...forExports].map((client) => ({
      rule: `${from(client)} tcp dport 2049`,
      text: `2049/tcp, NFS, for ${client}`,
    })),
  ];
}

/** Which ports of the machine are open for whom. Everything is open over Tailscale anyway. */
const openPorts = (machine: Machine) => [
  ...machine.ports.map((port) => ({
    rule: `${port.protocol} dport ${portText(port).split("/")[0]}`,
    text: `${portText(port)} for everybody`,
  })),
  ...openShares(machine),
];

const from = (client: string) =>
  `${isVersion6(client) ? "ip6" : "ip"} saddr ${client}`;

export function lookAtPorts(
  machine: Machine,
  run: Run,
  memory: Memory,
  paths: Paths,
  changes: Queue,
): Findings {
  const found: Findings = { changes: [], problems: [] };
  // No app can have a name that begins like this, and each app has a file of its own.
  const path = join(paths.etc, "snakeden/firewall.d/_machine.nft");
  const before = readOptional(path);
  const rows = openPorts(machine);
  const isUnfinished = memory.isUnfinished("ports");
  if (rows.length === 0 && before === undefined && !isUnfinished) return found;
  const content =
    header +
    rows
      .map(
        ({ rule }) =>
          `${inOneLine(`add rule inet snakeden allowed ${rule} accept`)}\n`,
      )
      .join("");
  const wanted = { path, content, mode: 0o644 };
  if (rows.length > 0 && isAsWanted(wanted) && !isUnfinished) return found;
  if (before !== undefined && !isOurs(before)) {
    found.problems.push(
      `Somebody has written ${path}. Move that file away, so that SnakeDen can write it.`,
    );
    return found;
  }
  found.changes.push({
    title: "Change the open ports of the machine",
    details:
      rows.length > 0 ? rows.map(({ text }) => text) : ["All are closed."],
    exact: content,
    make: async () => {
      if (rows.length > 0) await checkRules(content, run);
      const change = async () => {
        if (rows.length > 0) putFile(wanted);
        else removeFile(path);
        const reload = ["systemctl", "reload", "snakeden-firewall.service"];
        await must(run, reload, "Couldn't open the ports.");
      };
      await changes.run(() => memory.finish("ports", change));
    },
  });
  return found;
}

/** The firewall ignores a file with a mistake in it, and says so only in its log. */
async function checkRules(content: string, run: Run): Promise<void> {
  const folder = mkdtempSync(join(tmpdir(), "snakeden-ports-"));
  try {
    const draft = join(folder, "machine.nft");
    writeFileSync(draft, content);
    await must(
      run,
      ["nft", "--check", "--file", draft],
      "The firewall doesn't take the new ports, so they stay as they were.",
    );
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}
