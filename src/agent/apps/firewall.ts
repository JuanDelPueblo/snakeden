import { existsSync, readFileSync, rmSync } from "node:fs";
import { isIPv6 } from "node:net";
import { join } from "node:path";
import type { Run } from "../run.ts";
import { writeSafely } from "../store.ts";
import { Queue } from "./queue.ts";
import type { Closing, Opening } from "../../config/openings.ts";
import { AppProblem } from "./types.ts";

/** What an app may do in the network. */
export type NetworkRights = {
  /** Ports of the machine that lead to it. */
  openings: Opening[];
  /** Published ports that app.toml doesn't open. */
  closings: Closing[];
  /** Bridges from which its containers may reach other devices in Tailscale. */
  waysOut: string[];
};

/** Lets apps in and out. Everything else stays closed from outside of Tailscale. */
export interface Firewall {
  /** Gives the app exactly these rights, and takes its others. */
  allow(app: string, rights: NetworkRights): Promise<void>;
  /** Brings back what it did before a restart of the machine. */
  load?(): Promise<void>;
}

const table = "inet snakeden";

/** The number and the address that the visitor used. Docker has put those of the container in their place by now. */
export function visitorsOf({ from, to, protocol, address }: Opening): string {
  const place = address
    ? `ct original ${isIPv6(address) ? "ip6" : "ip"} daddr ${address} `
    : "";
  const port = from === to ? from : `${from}-${to}`;
  return `${place}meta l4proto ${protocol} ct original proto-dst ${port}`;
}

function rulesFor({ openings, waysOut }: NetworkRights): string[] {
  const rules = openings.flatMap((opening) => {
    const rule = `${visitorsOf(opening)} accept`;
    // "allowed" is for what a program of the machine takes, which Docker can be for an IPv6 address.
    return [
      `add rule ${table} allowed ${rule}`,
      `add rule ${table} published ${rule}`,
    ];
  });
  const isBridge = (name: string) => /^[\w.-]{1,15}$/.test(name);
  for (const bridge of waysOut.filter(isBridge)) {
    rules.push(`add rule ${table} tailnet iifname "${bridge}" accept`);
  }
  if (rules.length === 0) return [];
  // An older system doesn't have these two. Without them, it would ignore the whole file.
  const chains = ["published", "tailnet"];
  return [...chains.map((name) => `add chain ${table} ${name}`), ...rules];
}

/** The firewall of the system image, which reads a file for each app. */
export function createFirewall(
  run: Run,
  folder = "/etc/snakeden/firewall.d",
  /** As in `MachineSettingsOptions.firewallChanges`. */
  changes = new Queue(),
): Firewall {
  return {
    allow: (app, rights) =>
      changes.run(async () => {
        const path = join(folder, `${app}.nft`);
        const rules = rulesFor(rights).map((rule) => `${rule}\n`);
        const before = existsSync(path) ? readFileSync(path, "utf8") : "";
        if (rules.join("") === before) return;
        const write = (text: string) =>
          text ? writeSafely(path, text, 0o644) : rmSync(path, { force: true });
        write(rules.join(""));
        const { code } = await run([
          ...["systemctl", "reload", "snakeden-firewall.service"],
        ]);
        if (code !== 0) {
          // The file must not say something that the firewall doesn't do.
          write(before);
          throw new AppProblem(
            "The firewall of this machine doesn't take the ports of this app.",
          );
        }
      }),
  };
}
