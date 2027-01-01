import { afterEach, beforeEach, expect, test } from "bun:test";
import { networkProfiles } from "./network.ts";
import { TestMachine } from "./test-machine.ts";

let machine: TestMachine;
const toml = (address: string, more = 'bridge = "br0"') => `
[network]
address = "${address}/24"
gateway = "192.0.2.1"
dns = ["192.0.2.1", "2001:db8::53"]
${more}
`;
beforeEach(() => {
  machine = new TestMachine();
  machine.toml = toml("192.0.2.10");
});
afterEach(() => machine.remove());

test("a bridge has the address, and the card is behind it", () => {
  const [main, port] = networkProfiles(
    {
      address: "192.0.2.10/24",
      gateway: "192.0.2.1",
      dns: ["192.0.2.1", "2001:db8::53"],
      bridge: "br0",
      nicOffload: false,
    },
    "02:00:00:00:00:0a",
  );
  expect(main!.content)
    .toBe(`# SnakeDen writes this file from machine.toml. Changes made here get lost.
[connection]
uuid=${main!.uuid}
id=snakeden-lan
type=bridge
autoconnect-priority=100
interface-name=br0
autoconnect-ports=1

[bridge]
mac-address=02:00:00:00:00:0A
stp=false

[ipv4]
method=manual
address1=192.0.2.10/24
gateway=192.0.2.1
dns=192.0.2.1;

[ipv6]
method=auto
dns=2001:db8::53;
`);
  expect(port!.content)
    .toBe(`# SnakeDen writes this file from machine.toml. Changes made here get lost.
[connection]
uuid=${port!.uuid}
id=snakeden-lan-port
type=ethernet
autoconnect-priority=100
controller=${main!.uuid}
port-type=bridge

[ethernet]
mac-address=02:00:00:00:00:0A

[ethtool]
feature-tso=false
feature-gso=false
feature-gro=false
`);
  expect(main!.uuid).toMatch(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
});

test("the network stays as it is when no card leads out", async () => {
  machine.broken.set("ip", "no");
  const { problems, changes } = await machine.settings().look();
  expect(changes).toEqual([]);
  expect(problems[0]?.text).toContain("Couldn't find the network card");
});
