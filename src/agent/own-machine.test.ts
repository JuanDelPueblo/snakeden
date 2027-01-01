import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { TestMachine } from "./machine/test-machine.ts";
import { MachineProblem } from "./machine/types.ts";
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

const start = (more: { roundMs?: number } = {}) =>
  new OwnMachine({
    folder: machine.folder,
    readFiles: async () => ({
      ...{ toml: machine.toml, secrets: machine.secrets },
      problem: secretsProblem,
    }),
    makeSettings: (readConfig) => machine.settings({ readConfig, ...more }),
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
  machine.toml = `pools = ["tank"]
[[group]]
name = "family"
gid = 1000
[[user]]
name = "sam"
uid = 1000
groups = ["family"]
[[share]]
name = "Films"
path = "/mnt/tank"
users = ["sam"]
`;
  machine.secrets = { SHARE_PASSWORD_SAM: "a long password" };
  let own = start();
  await own.look();
  const seen = () => own.current().look!.id;
  expect(own.changesNetwork(seen())).toBe(false);
  machine.broken.set("testparm", "trouble");
  const failing = own.change({ kind: "apply-machine", seen: seen() }, quiet);
  await expect(failing).rejects.toThrow("Samba doesn't take the new shares");

  own = start();
  await own.recover();
  await own.look();
  expect(own.current().failed?.changes).toMatchObject([
    { title: "Change the shares for computers" },
  ]);
  machine.broken.clear();
  await own.change({ kind: "apply-machine", seen: seen() }, quiet);
  expect(own.current().failed).toBeUndefined();
  expect(own.current().look?.changes).toEqual([]);
});

test("a change of the network is told from the others", async () => {
  machine.toml = network;
  machine.hasNetwork = false;
  const own = start();
  await own.look();
  expect(own.changesNetwork(own.current().look!.id)).toBe(true);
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
  own.forgetLook();
  await own.lookAgain();
  expect(own.current().look!.at).not.toBe(at);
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

test("what is only sometimes there never costs the whole report", () => {
  const quiet = spyOn(console, "error").mockImplementation(() => {});
  const at = "2026-01-01T00:00:00.000Z";
  const fitting = fitOwnState(
    state({
      tokens: [{ name: "x".repeat(300), endsAt: at }],
      comeback: {
        ...{ at, cause: "cut", apps: 1, vms: 0, missingVms: [] },
        missingApps: [`Wiki\uD800${"x".repeat(400)}`],
      },
      dns: { app: "Pi hole" } as unknown as OwnState["dns"],
    }),
  );
  quiet.mockRestore();
  expect(fitting.tokens).toBeUndefined();
  expect(fitting.dns).toBeUndefined();
  expect(fitting.comeback!.missingApps[0]).toStartWith("Wiki");
});

/** One whose answer to a program can be held back, as on a machine that is busy. */
function startSlowly(program: string) {
  const { run } = machine;
  const held: (() => void)[] = [];
  let isHeld = false;
  machine.run = async (command, options) => {
    const answer = await run(command, options);
    if (isHeld && command.join(" ").startsWith(program)) {
      isHeld = false;
      await new Promise<void>((resolve) => void held.push(resolve));
    }
    return answer;
  };
  return {
    hold: () => void (isHeld = true),
    async release() {
      held.shift()!();
      await Bun.sleep(20);
    },
    async isWaiting() {
      while (held.length === 0) await Bun.sleep(1);
    },
  };
}
const power = () => told.at(-1)?.ups?.power;

test("a power failure stays known when a den connects in the same moment", async () => {
  machine.toml = 'pools = ["tank"]\n\n[ups]\nshutdown_after = 300\n';
  machine.ups = "ups.status: OL\n";
  const slow = startSlowly("zfs list");
  const own = start({ roundMs: 20 });
  await own.look();
  await own.change(
    { kind: "apply-machine", seen: own.current().look!.id },
    quiet,
  );
  const end = new AbortController();
  const watching = own.watch(end.signal);
  while (power() !== "outlet") await Bun.sleep(5);

  slow.hold();
  const connected = own.tellNow(true);
  await slow.isWaiting();
  machine.ups = "ups.status: OB DISCHRG\n";
  while (power() !== "battery") await Bun.sleep(5);
  const before = told.length;
  await slow.release();
  await connected;
  expect(own.isOnBattery()).toBe(true);
  expect(told.slice(before).map(({ ups }) => ups?.power)).not.toContain(
    "outlet",
  );

  // The other way round, the power is back for the one that asks later.
  slow.hold();
  await slow.isWaiting();
  machine.ups = "ups.status: OL\n";
  await own.tellNow();
  expect(power()).toBe("outlet");
  await slow.release();
  await Bun.sleep(100);
  expect(power()).toBe("outlet");
  end.abort();
  await watching;
});

test("a look at Git that took longer doesn't bring back what was there before", async () => {
  machine.toml = 'pools = ["tank"]\n\n[ups]\nshutdown_after = 300\n';
  const slow = startSlowly("zfs list");
  const own = start();
  await own.recover();
  slow.hold();
  const older = own.look();
  await slow.isWaiting();
  machine.toml = "";
  await own.look();
  const { id } = own.current().look!;
  await slow.release();
  await older;
  expect(own.current().look!.id).toBe(id);
});

test("a VM that says something strange about its network can still be seen", () => {
  const error = spyOn(console, "error").mockImplementation(() => {});
  const vm = {
    ...{ name: "dev", cpus: 2, memory: 2 ** 30, autostart: true },
    state: "running" as const,
  };
  const network = {
    cards: [{ name: "x".repeat(500), mac: "02:00:00:12:34:56", addresses: [] }],
    others: [],
  };
  const state = { ...start().current(), vms: [{ ...vm, network }] };
  expect(fitOwnState(state).vms).toEqual([vm]);
  error.mockRestore();
});

test("changes on trial are told, and gone once somebody has kept them", async () => {
  const trial = {
    titles: ["Close incoming ports"],
    until: "2027-01-02T14:35:00.000Z",
  };
  let current: typeof trial | undefined = trial;
  const own = new OwnMachine({
    folder: machine.folder,
    readFiles: async () => ({ toml: "", secrets: {} }),
    makeSettings: (readConfig) => {
      const settings = machine.settings({ readConfig });
      return {
        ...settings,
        look: async () => ({ ...(await settings.look()), isOnlyShown: true }),
        state: async () => ({
          ...(await settings.state()),
          ...(current && { trial: current }),
        }),
        keep: async () => {
          if (!current) throw new MachineProblem("Undone already.");
          current = undefined;
        },
      };
    },
    tell: (one) => told.push(one),
  });
  await own.look();
  await own.tellNow();
  expect(told.at(-1)).toMatchObject({ trial, look: { isOnlyShown: true } });
  await own.keep();
  expect(told.at(-1)?.trial).toBeUndefined();
  await expect(own.keep()).rejects.toThrow("Undone already.");
});
