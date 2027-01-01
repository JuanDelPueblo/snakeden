import { isIPv6 } from "node:net";
import type { Opening } from "../../config/openings.ts";

/** What an app may do in the network. */
export type NetworkRights = {
  /** Ports of the machine that lead to it. */
  openings: Opening[];
  /** Published ports that app.toml doesn't open. */
  closings: Opening[];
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

/** The number and the address that the visitor used. Docker has put those of the container in their place by now. */
export function visitorsOf({ from, to, protocol, address }: Opening): string {
  const place = address
    ? `ct original ${isIPv6(address) ? "ip6" : "ip"} daddr ${address} `
    : "";
  const port = from === to ? from : `${from}-${to}`;
  return `${place}meta l4proto ${protocol} ct original proto-dst ${port}`;
}
