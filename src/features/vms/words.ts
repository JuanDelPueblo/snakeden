import type { Vm, VmNetwork } from "@/core/types.ts";
import { formatBytes } from "@/web/format.ts";

/** Where a network card leads. */
export function networkName({
  network,
  isHome,
}: Pick<VmNetwork["cards"][number], "network" | "isHome">): string {
  if (!network) return "Unknown";
  return isHome ? `Home network, ${network}` : `Internal network, ${network}`;
}

/** What else a VM is connected with has a name that only the system in it understands. */
export function otherName(name: string): string {
  if (/^tailscale/.test(name)) return "Tailscale";
  if (/^zt/.test(name)) return "ZeroTier";
  if (/^wg/.test(name)) return `WireGuard, ${name}`;
  if (/^(tun|tap|ppp)/.test(name)) return `VPN, ${name}`;
  return name;
}

/** Says why something is missing, and how to get it. */
export function networkNote(
  { state }: Pick<Vm, "state">,
  { cards, others, hasTools, lastAddress }: VmNetwork,
): string | undefined {
  if (state !== "running" || hasTools === undefined) return undefined;
  const hasAddress = [...cards, ...others].some(
    ({ addresses }) => addresses.length > 0,
  );
  if (hasTools) {
    if (hasAddress) return undefined;
    return lastAddress
      ? "The VM has no address now."
      : "The VM has no address yet.";
  }
  return hasAddress || lastAddress
    ? "Install the Incus agent in the VM to see all of its addresses."
    : "No address known yet. Install the Incus agent in the VM to see its addresses.";
}

/** For example "1.2 GB, now 350 kB/s". */
export function trafficWords(bytes: number, perSecond?: number): string {
  const all = formatBytes(bytes);
  return perSecond === undefined
    ? all
    : `${all}, now ${formatBytes(perSecond)}/s`;
}
