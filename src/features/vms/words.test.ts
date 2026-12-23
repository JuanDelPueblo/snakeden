import { expect, test } from "bun:test";
import type { VmNetwork } from "../../core/types.ts";
import { networkName, networkNote, otherName, trafficWords } from "./words.ts";

const card = (...addresses: string[]) => ({
  ...{ name: "enp5s0", mac: "02:00:00:12:34:56", addresses },
});
const network = (change: Partial<VmNetwork>): VmNetwork => ({
  ...{ cards: [card()], others: [], ...change },
});

test("a network says where it leads", () => {
  expect(networkName({ network: "br0", isHome: true })).toBe(
    "Home network, br0",
  );
  expect(networkName({ network: "incusbr0" })).toBe(
    "Internal network, incusbr0",
  );
  expect(networkName({})).toBe("Unknown");
  expect(["tailscale0", "wg0", "tun1", "Ethernet 2"].map(otherName)).toEqual([
    ...["Tailscale", "WireGuard, wg0", "VPN, tun1", "Ethernet 2"],
  ]);
});

test("a missing address has a reason, but not while the VM is off", () => {
  const running = { state: "running" as const };
  expect(networkNote({ state: "stopped" }, network({}))).toBeUndefined();
  expect(networkNote(running, network({ hasTools: false }))).toContain(
    "No address known yet. Install the Incus agent",
  );
  const known = { cards: [card("192.0.2.45")] };
  expect(networkNote(running, network({ ...known, hasTools: false }))).toBe(
    "Install the Incus agent in the VM to see all of its addresses.",
  );
  expect(networkNote(running, network({ hasTools: true }))).toBe(
    "The VM has no address yet.",
  );
  // Next to the last address, "no address yet" would be wrong.
  const before = { lastAddress: "192.0.2.77" };
  expect(networkNote(running, network({ ...before, hasTools: true }))).toBe(
    "The VM has no address now.",
  );
  expect(
    networkNote(running, network({ ...before, hasTools: false })),
  ).not.toContain("yet");
  expect(
    networkNote(running, network({ ...known, hasTools: true })),
  ).toBeUndefined();
});

test("what a VM moves is told with its speed, once that is known", () => {
  expect(trafficWords(1.2e9)).toBe("1.2 GB");
  expect(trafficWords(1.2e9, 350_000)).toBe("1.2 GB, now 350 kB/s");
  expect(trafficWords(0, 0)).toBe("0 B, now 0 B/s");
});
