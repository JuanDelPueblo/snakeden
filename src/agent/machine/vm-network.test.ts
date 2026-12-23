import { expect, test } from "bun:test";
import type { Instance } from "./incus.ts";
import {
  type LiveState,
  mainAddress,
  networkOfVm,
  cardsOnHost,
} from "./vm-network.ts";

const mac = "02:00:00:12:34:56";
const vm = { name: "dev", mac };
const instance = {
  config: {
    "volatile.lab.hwaddr": "00:16:3E:AA:BB:CC",
    "volatile.lab.host_name": "tap12ab34cd",
    "volatile.lan.host_name": "../../../etc",
  },
  devices: {
    lab: { type: "nic", network: "incusbr0" },
    disk: { type: "disk", source: "/dev/zvol/tank/vms/dev" },
    lan: { type: "nic", nictype: "bridged", parent: "br0", hwaddr: mac },
  },
} as unknown as Instance;
const address = (family: string, address: string, scope = "global") => ({
  ...{ family, address, scope },
});

/** As the agent of Incus lists it, in no special order. */
const withTools: LiveState = {
  processes: 120,
  network: {
    tailscale0: {
      ...{ hwaddr: "", state: "up" },
      addresses: [
        address("inet6", "fe80::1", "link"),
        address("inet", "100.101.102.103"),
        address("inet6", "fd7a:115c:a1e0::1"),
      ],
    },
    docker0: {
      ...{ hwaddr: "02:42:ac:11:00:02", state: "up" },
      addresses: [address("inet", "172.17.0.1")],
    },
    lo: { addresses: [address("inet", "127.0.0.1", "local")], hwaddr: "" },
    enp6s0: { hwaddr: "00:16:3e:aa:bb:cc", state: "down", addresses: [] },
    enp5s0: {
      ...{ hwaddr: mac.toUpperCase(), state: "up" },
      addresses: [
        address("inet6", "2001:db8::45"),
        address("inet6", "fe80::ff:fe12:3456", "link"),
        address("inet", "192.0.2.45"),
      ],
    },
  },
};

test("the address in the network at home comes before those of Tailscale and Docker", () => {
  const network = networkOfVm(vm, instance, withTools, "br0");
  expect(network).toEqual({
    cards: [
      {
        ...{ name: "enp5s0", mac, network: "br0", isHome: true, isUp: true },
        addresses: ["192.0.2.45", "2001:db8::45"],
      },
      {
        ...{ name: "enp6s0", mac: "00:16:3e:aa:bb:cc", network: "incusbr0" },
        ...{ isUp: false, addresses: [] },
      },
    ],
    others: [
      {
        name: "tailscale0",
        addresses: ["100.101.102.103", "fd7a:115c:a1e0::1"],
      },
    ],
    hasTools: true,
  });
  expect(mainAddress(network)).toBe("192.0.2.45");
});

test("without a program in the VM, the cards of Incus say what is known", () => {
  // Incus lists the devices then, some versions without the address of the card.
  const live: LiveState = {
    processes: -1,
    network: {
      lan: {
        ...{ hwaddr: "", state: "up" },
        addresses: [address("inet", "192.0.2.45")],
      },
    },
  };
  const network = networkOfVm(vm, instance, live, "br0");
  expect(network.cards[0]).toMatchObject({
    ...{ name: "lan", addresses: ["192.0.2.45"], isUp: true },
  });
  expect(network.others).toEqual([]);
  expect(network.hasTools).toBe(false);
});

test("a VM that is off still says how it's connected, and strange names do no harm", () => {
  expect(networkOfVm(vm, instance, undefined, "br0")).toEqual({
    cards: [
      { name: "lan", mac, network: "br0", isHome: true, addresses: [] },
      {
        ...{ name: "lab", mac: "00:16:3e:aa:bb:cc", network: "incusbr0" },
        addresses: [],
      },
    ],
    others: [],
  });
  expect(networkOfVm(vm, undefined, undefined, "br0").cards).toEqual([
    { name: "lan", mac, network: "br0", isHome: true, addresses: [] },
  ]);
  const long = "x\u0007".repeat(60);
  const odd: LiveState = {
    processes: 1,
    network: {
      [long]: { addresses: [address("inet", "192.0.2.9")] },
      bad: { addresses: [address("inet", "$(reboot)")] },
    },
  };
  expect(networkOfVm(vm, instance, odd, "br0").others).toEqual([
    { name: "x".repeat(40), addresses: ["192.0.2.9"] },
  ]);
});

test("a bridge or a VLAN on a card counts to the card, as in Proxmox", () => {
  const inVm = (network: LiveState["network"]) =>
    networkOfVm(vm, instance, { processes: 90, network }, "br0");
  const bridged = inVm({
    ens18: { hwaddr: mac, state: "up", addresses: [] },
    vmbr0: { hwaddr: mac, addresses: [address("inet", "192.0.2.45")] },
  });
  expect(bridged.cards[0]).toMatchObject({
    ...{ name: "vmbr0", addresses: ["192.0.2.45"] },
  });
  expect(bridged.others).toEqual([]);
  const tagged = inVm({
    ens18: { hwaddr: mac, addresses: [address("inet", "192.0.2.45")] },
    "ens18.20": { hwaddr: mac, addresses: [address("inet", "198.51.100.45")] },
  });
  expect(tagged.cards[0]).toMatchObject({
    ...{ name: "ens18", addresses: ["192.0.2.45", "198.51.100.45"] },
  });
});

test("networks between containers are never the way to a VM", () => {
  const inside = [
    ...["hassio", "vxlan.calico", "kube-ipvs0", "cilium_host", "docker0"],
    ...["br-1234", "lxc_health", "nerdctl0", "tunl0", "weave"],
  ];
  const network = Object.fromEntries(
    inside.map((name) => [
      name,
      { addresses: [address("inet", "172.30.32.1")] },
    ]),
  );
  const found = networkOfVm(vm, instance, { processes: 9, network }, "br0");
  expect(found.others).toEqual([]);
  expect(mainAddress(found)).toBeUndefined();
});

test("an address that only means something in the VM is left out", () => {
  const zone = address("inet6", `2001:db8::1%${"x".repeat(400)}`);
  const network = { enp5s0: { hwaddr: mac, addresses: [zone] } };
  const found = networkOfVm(vm, instance, { processes: 9, network }, "br0");
  expect(found.cards[0]!.addresses).toEqual([]);
});

test("only names that Linux gives to network cards lead to its counters", () => {
  expect(cardsOnHost(instance)).toEqual([
    { mac: "00:16:3e:aa:bb:cc", host: "tap12ab34cd" },
  ]);
});
