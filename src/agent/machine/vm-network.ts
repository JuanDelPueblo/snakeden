import { isIP } from "node:net";
import type { Machine } from "../../config/machine.ts";
import { Incus, type Instance } from "./incus.ts";
import type { VmNetwork } from "./types.ts";

type Vm = Machine["vms"][number];

/** One network card or one of the VM's own interfaces, as Incus names it. */
type Interface = {
  addresses?: { family: string; address: string; scope: string }[] | null;
  hwaddr?: string;
  state?: string;
};
export type LiveState = {
  /** Undefined or below zero when no program in the VM answers. */
  processes?: number;
  network?: Record<string, Interface> | null;
};

const most = 20;
/** The VM itself names these. The den refuses strange ones, and would then not show the VM at all. */
const cleanName = (name: string) =>
  name
    .replace(/[\p{Cc}\p{Cf}]/gu, "")
    .slice(0, 40)
    .toWellFormed() || "?";

const statePath = (name: string) => `/1.0/instances/${name}/state`;

/** What Incus knows about a VM that runs. Undefined when it doesn't say. */
export const liveState = async (incus: Incus, name: string) =>
  // Only for people, and the rest is known without.
  await incus.find<LiveState>(statePath(name), 10_000).catch(() => undefined);

/**
 * With the agent of Incus in the VM, these are all interfaces that the VM has. Without it, Incus knows the
 * cards and whichever addresses this machine has heard from.
 */
export function networkOfVm(
  { mac }: Pick<Vm, "mac">,
  instance: Instance | undefined,
  live: LiveState | undefined,
  homeBridge: string | undefined,
): VmNetwork {
  const found = Object.entries(live?.network ?? {});
  const hasTools = (live?.processes ?? -1) >= 0;
  const nics = cardsOf(instance, mac, homeBridge);
  const cards = nics.map(({ device, mac, network }) => {
    const [name, one] = interfaceOf(found, device, mac);
    return {
      ...{ name: cleanName(name), mac, ...(network && { network }) },
      ...(network !== undefined &&
        network === homeBridge && { isHome: true as const }),
      ...(one?.state && { isUp: one.state === "up" }),
      addresses: addressesOf(one),
    };
  });
  const names = new Set(
    nics.map(({ device, mac }) => interfaceOf(found, device, mac)[0]),
  );
  const others = found
    .filter(
      ([name, { hwaddr }]) =>
        !names.has(name) &&
        !nics.some((one) => one.mac === hwaddr?.toLowerCase()) &&
        !isInside(name),
    )
    .map(([name, one]) => ({
      ...{ name: cleanName(name), addresses: addressesOf(one) },
    }))
    .filter(({ addresses }) => addresses.length > 0)
    .slice(0, most);
  return { cards, others, ...(live && { hasTools }) };
}

/** Where to reach a VM: over its card, and only then over something that runs in it, such as Tailscale. */
export const mainAddress = ({ cards, others }: VmNetwork) =>
  [
    ...cards.toSorted((a, b) => Number(!a.isHome) - Number(!b.isHome)),
    ...others,
  ]
    .flatMap(({ addresses }) => addresses)
    .at(0);

/** The cards of a VM that runs, with the names that Linux has for their other ends on this machine. */
export const cardsOnHost = (instance: Instance) =>
  nicsOf(instance).flatMap(({ device, mac }) => {
    const host = instance.config[`volatile.${device}.host_name`] ?? "";
    return /^[\w-]{1,15}$/.test(host) ? [{ mac, host }] : [];
  });

/** Its network cards. One that Incus has lost still has the one of machine.toml. */
function cardsOf(
  instance: Instance | undefined,
  mac: string,
  homeBridge: string | undefined,
) {
  const found = instance ? nicsOf(instance) : [];
  if (found.length === 0) return [{ device: "lan", mac, network: homeBridge }];
  // The one of machine.toml comes first.
  return found.toSorted(
    (a, b) => Number(a.mac !== mac) - Number(b.mac !== mac),
  );
}

const nicsOf = ({ devices, config }: Instance) =>
  Object.entries(devices)
    .flatMap(([device, { type, parent, network, hwaddr }]) => {
      const own = hwaddr ?? config[`volatile.${device}.hwaddr`] ?? "";
      return type === "nic" && /^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/i.test(own)
        ? { device, mac: own.toLowerCase(), network: parent ?? network }
        : [];
    })
    .slice(0, most);

/**
 * What the VM has made of a card. A bridge or a VLAN on top of it has the same MAC address, and often it is
 * the bridge that has the IP address, as in Proxmox.
 */
function interfaceOf(
  found: [string, Interface][],
  device: string,
  mac: string,
): [string, Interface | undefined] {
  const all = found.filter(([, one]) => one.hwaddr?.toLowerCase() === mac);
  const best =
    all.find(([, one]) => addressesOf(one).length > 0) ??
    all[0] ??
    // Incus leaves out the address of the card in some versions.
    found.find(([name, { hwaddr }]) => name === device && !hwaddr);
  if (!best) return [device, undefined];
  if (all.length < 2) return best;
  const [name, one] = best;
  const addresses = all.flatMap(([, { addresses }]) => addresses ?? []);
  return [name, { ...one, addresses }];
}

/** Those that others can use, version 4 first, because people can remember it. */
function addressesOf(one: Interface | undefined): string[] {
  const all = (one?.addresses ?? []).filter(({ scope }) => scope === "global");
  const of = (family: string) =>
    all.flatMap((one) => (one.family === family ? one.address : []));
  return (
    [...new Set([...of("inet"), ...of("inet6")])]
      // One with a zone, such as "fe80::1%eth0", means something only in the VM, and can be of any length.
      .filter((address) => isIP(address) !== 0 && !address.includes("%"))
      .slice(0, most)
  );
}

/** Networks between the containers in the VM. Nobody else can reach these. */
const isInside = (name: string) =>
  /^(lo$|docker|hassio|br-|veth|virbr|cni|flannel|vxlan|kube|cilium|weave|nerdctl|podman|lxc|lxd|incusbr|cali|tunl)/.test(
    name,
  );
