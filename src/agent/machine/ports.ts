import { exportClients, type Machine } from "../../config/machine.ts";
import { isVersion6, networkOf } from "../../config/addresses.ts";
import { clientsOf } from "./shares.ts";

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

const from = (client: string) =>
  `${isVersion6(client) ? "ip6" : "ip"} saddr ${client}`;
