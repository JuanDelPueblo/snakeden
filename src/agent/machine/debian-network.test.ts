import { expect, test } from "bun:test";
import { userOfCard, withoutCard } from "./debian-network.ts";

test("takes one card away from ifupdown, and leaves the others", () => {
  const before = `source /etc/network/interfaces.d/*

auto lo
iface lo inet loopback

# The primary network interface
allow-hotplug enp1s0
iface enp1s0 inet static
  address 192.0.2.10/24
  gateway 192.0.2.1
iface enp1s0 inet6 auto
auto enp1s0 enp2s0
iface enp2s0 inet dhcp
`;
  const after = `source /etc/network/interfaces.d/*

auto lo
iface lo inet loopback

# The primary network interface
#snakeden# allow-hotplug enp1s0
#snakeden# iface enp1s0 inet static
#snakeden#   address 192.0.2.10/24
#snakeden#   gateway 192.0.2.1
#snakeden# iface enp1s0 inet6 auto
#snakeden# auto enp1s0 enp2s0
auto enp2s0
iface enp2s0 inet dhcp
`;
  expect(withoutCard(before, "enp1s0")).toBe(after);
  // A second time, nothing is left to take away.
  expect(withoutCard(after, "enp1s0")).toBe(after);
  // Neither does a card with a name that only begins the same.
  expect(withoutCard(before, "enp1s")).toBe(before);
});

test("finds a bridge that somebody else has made of the card", () => {
  const own = "auto enp1s0\niface enp1s0 inet dhcp\n";
  expect(userOfCard(own, "enp1s0")).toBeUndefined();
  const bridge = `${own}
iface br0 inet static
  address 192.0.2.10/24
  bridge_ports enp1s0 enp2s0
iface enp3s0 inet dhcp
`;
  expect(userOfCard(bridge, "enp1s0")).toBe("br0");
  expect(userOfCard(bridge, "enp3s0")).toBeUndefined();
  expect(userOfCard(bridge.replaceAll("\n  b", "\n  #b"), "enp1s0")).toBe(
    undefined,
  );
});
