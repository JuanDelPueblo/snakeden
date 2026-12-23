import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { TestMachine } from "./machine/test-machine.ts";
import { OwnMachine } from "./own-machine.ts";
import { fitOwnState } from "./own-state.ts";
import type { OwnState } from "./protocol.ts";

let machine: TestMachine;
let told: OwnState[];
let secretsProblem: string | undefined;
beforeEach(() => {
  machine = new TestMachine();
  machine.addPool("tank", { "tank/photos": {} });
  told = [];
  secretsProblem = undefined;
});
afterEach(() => machine.remove());

const start = () =>
  new OwnMachine({
    folder: machine.folder,
    readFiles: async () => ({
      ...{ toml: machine.toml, secrets: machine.secrets },
      problem: secretsProblem,
    }),
    makeSettings: (readConfig) => machine.settings({ readConfig }),
    tell: (state) => told.push(state),
  });
const quiet = () => {};

const network = `
[network]
address = "192.0.2.10/24"
gateway = "192.0.2.1"
dns = []
`;

test("a failed change is remembered until it worked, also after a restart", async () => {
  machine.toml = `pools = ["tank"]\n${network}`;
  let own = start();
  await own.look();
  const seen = () => own.current().look!.id;
  expect(own.changesNetwork(seen())).toBe(true);
  machine.isDenThere = false;
  const failing = own.change({ kind: "apply-machine", seen: seen() }, quiet);
  await expect(failing).rejects.toThrow(
    "Change the network: SnakeDen can't be reached with the new settings. The old settings are back.",
  );

  own = start();
  await own.recover();
  await own.look();
  expect(own.current().failed?.changes).toMatchObject([
    { title: "Change the network" },
  ]);
  machine.isDenThere = true;
  await own.change({ kind: "apply-machine", seen: seen() }, quiet);
  expect(own.current().failed).toBeUndefined();
  expect(own.current().look?.changes).toEqual([]);
});

test("nothing is said twice, and nothing before the first look", async () => {
  machine.toml = 'pools = ["tank"]';
  const own = start();
  await own.look();
  expect(told).toEqual([]);
  await own.tellNow();
  await own.tellNow();
  await own.look();
  expect(told).toHaveLength(1);
  // A new connection knows nothing.
  await own.tellNow(true);
  expect(told).toHaveLength(2);
});

test("secrets that can't be read are a problem, and the rest still works", async () => {
  machine.toml = 'pools = ["tank"]';
  secretsProblem = "This machine can't decrypt the secrets.env.";
  const own = start();
  await own.look();
  expect(own.current()).toMatchObject({
    look: { problems: [secretsProblem] },
  });
  machine.toml = "pools = 1";
  await own.look();
  expect(own.current().look).toBeUndefined();
  expect(own.current().problem).toContain("machine.toml has a mistake");
});

test("asking Git again and again doesn't mean to look again and again", async () => {
  machine.toml = 'pools = ["tank"]';
  const own = start();
  await own.lookAgain();
  const { at } = own.current().look!;
  await Bun.sleep(3);
  await own.lookAgain();
  expect(own.current().look!.at).toBe(at);
  machine.toml = 'pools = ["tank", "usb"]';
  await own.lookAgain();
  expect(own.current().look!.at).not.toBe(at);
});

const state = (change: Partial<OwnState>): OwnState => ({
  ...{ now: "2026-01-01T00:00:00.000Z", missingPools: [], shares: [] },
  ...{ exports: [], snapshots: [], vms: [], news: [], ...change },
});

test("a state that is too large says that there is more", () => {
  const changes = Array.from({ length: 250 }, (_, i) => ({
    title: `Change ${i}`,
    details: Array.from({ length: 150 }, () => "x".repeat(400)),
  }));
  const at = "2026-01-01T00:00:00.000Z";
  const { look } = fitOwnState(
    state({ look: { id: "a", at, changes, problems: [] } }),
  );
  expect(look!.changes).toHaveLength(200);
  expect(look!.changes[0]!.details).toEqual([
    ...Array.from({ length: 4 }, () => "x".repeat(400)),
    "And 146 more lines.",
  ]);
  expect(look!.changes.at(-1)).toMatchObject({ title: "Make 51 more changes" });
});

test("one strange entry doesn't hide the others", () => {
  const share = {
    ...{ name: "Photos", path: "/mnt/tank/photos", users: ["sam"] },
    isWritable: true,
  };
  const quiet = spyOn(console, "error").mockImplementation(() => {});
  const { shares, ups } = fitOwnState(
    state({
      shares: [{ ...share, name: "x".repeat(300) }, share],
      ups: {
        ...{ power: "outlet", isLow: false, needsNewBattery: false },
        ...{ charge: 101, load: -1 },
      },
    }),
  );
  quiet.mockRestore();
  expect(shares).toEqual([share]);
  expect(ups).toMatchObject({ power: "outlet" });
  expect(ups?.problem).toContain("doesn't understand");
});
