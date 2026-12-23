import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  oldestProtocol,
  protocolVersion,
  sharedProtocol,
} from "../../agent/protocol.ts";
import { newKeyPair, newNonce } from "../../agent/seal.ts";
import { Problem } from "../../core/drivers.ts";
import {
  bootB,
  dial,
  greet,
  greetingFor,
  agentOf,
  joinDen,
  readCommand,
  reportOf,
  type TestDen,
  testDen,
  until,
  untilState,
} from "./fake-agent.ts";

const dens: TestDen[] = [];
const start = (...options: Parameters<typeof testDen>) => {
  const den = testDen(...options);
  dens.push(den);
  return den;
};
afterEach(async () => {
  for (const den of dens.splice(0)) await den.stop();
});

async function invited(den: TestDen, name = "Cloud server") {
  const invitation = await den.care.invite({ name });
  return { ...invitation, ...readCommand(invitation.command) };
}

const refusal = (attempt: Promise<unknown>) =>
  attempt.then(
    () => "accepted",
    (error: Error) => error.message,
  );

test("nothing answers until the first machine is invited", async () => {
  const den = start();
  mkdirSync(join(den.folder, "agent"));
  await Bun.write(join(den.folder, "agent/install.sh"), "echo hello");
  await Bun.write(join(den.folder, "agent/releases.json"), "{}");
  const get = (path: string) => fetch(den.url + path);

  expect((await get("/agent/install.sh")).status).toBe(404);
  expect(readdirSync(den.folder)).not.toContain("den-key.json");

  const { command, denKey, key } = await invited(den);
  expect(command).toBe(
    `curl -fsSL https://den.example.com/agent/install.sh | sh -s -- https://den.example.com ${key}.${denKey}`,
  );
  expect(statSync(join(den.folder, "den-key.json")).mode & 0o777).toBe(0o600);
  const script = await get("/agent/install.sh");
  expect(await script.text()).toBe("echo hello");
  expect(script.headers.get("cache-control")).toBe("no-store");
  expect(script.headers.get("x-content-type-options")).toBe("nosniff");
  for (const path of [
    "/agent/releases.json",
    "/agent/program/x64.gz",
    "/agent/program/..%2f..%2fden-key.json",
    "/agent/connect",
  ]) {
    expect((await get(path)).status).toBe(404);
  }
});

test("a machine joins, connects and shows its state", async () => {
  const den = start();
  const identity = await joinDen(den);

  expect(identity.machineId).toBe("cloud-server");
  expect(den.connection("cloud-server")?.state).toBe("connecting");
  await agentOf(den, identity);
  expect(den.machine("cloud-server")).toMatchObject({
    name: "Cloud server",
    online: true,
    system: { name: "AlmaLinux 10.3" },
  });
  expect(den.connection("cloud-server")?.name).toBe(
    "Apps and system of Cloud server",
  );
});

test("names that can't be used are refused", async () => {
  const den = start();
  await joinDen(den, { name: "Home server" });
  for (const name of ["", "é", "x".repeat(61), "home  SERVER", "a\u001b[2Jb"]) {
    expect(() => den.care.invite({ name })).toThrow(Problem);
  }
  expect(() => den.care.invite({ id: "other" })).toThrow(
    "This machine doesn't exist anymore.",
  );
});

test("the same machine can use a command again, and no other", async () => {
  const den = start();
  const { key, denKey } = await invited(den);
  const keys = newKeyPair();
  const wanted = { kind: "join", key, keys, denKey } as const;
  await greet(den.url, wanted);
  expect((await greet(den.url, wanted)).machineId).toBe("cloud-server");
  expect(
    await refusal(greet(den.url, { ...wanted, keys: newKeyPair() })),
  ).toStartWith("Another machine has used this command.");
  // The first one still counts.
  await agentOf(den, {
    keys,
    denKey,
    machineId: "cloud-server",
    run: newNonce(),
  });
});

test("of two machines with one command, exactly one joins", async () => {
  const den = start();
  const { key, denKey } = await invited(den);
  const results = await Promise.all(
    [1, 2, 3, 4].map(() =>
      refusal(
        greet(den.url, { kind: "join", key, keys: newKeyPair(), denKey }),
      ),
    ),
  );
  expect(results.filter((one) => one === "accepted")).toHaveLength(1);
});

test("a command ends after 30 minutes or with the next one", async () => {
  let now = Date.now();
  const den = start({ now: () => now });
  const first = await invited(den);
  const second = await invited(den);
  const third = await invited(den, "Other server");
  const keys = newKeyPair();
  const use = ({ key, denKey }: typeof first) =>
    refusal(greet(den.url, { kind: "join", key, keys, denKey }));

  expect(await use(first)).toStartWith("This command doesn't work anymore.");
  now += 29 * 60_000;
  expect(await use(second)).toBe("accepted");
  now += 60_000;
  // Also for the machine that has used it.
  expect(await use(second)).not.toBe("accepted");
  expect(await use(third)).not.toBe("accepted");
  expect(den.machines.entries).toHaveLength(1);
});

test("a command doesn't live longer when the clock of the den is set back", async () => {
  const real = Date.now();
  let now = real;
  const den = start({ now: () => now });
  const { key, denKey } = await invited(den);
  const use = () =>
    refusal(greet(den.url, { kind: "join", key, keys: newKeyPair(), denKey }));

  now = real - 365 * 24 * 60 * 60_000;
  expect(await use()).toStartWith("This command is too old.");
  // A small correction does no harm.
  now = real - 60_000;
  expect(await use()).toBe("accepted");
});

test("only an invitation for the same machine replaces its key", async () => {
  const den = start();
  const before = await joinDen(den);
  const other = await invited(den, "Other server");
  expect(
    await refusal(
      greet(den.url, {
        kind: "join",
        key: other.key,
        denKey: other.denKey,
        keys: before.keys,
      }),
    ),
  ).toStartWith("This machine is in SnakeDen under another name.");

  const after = await joinDen(den, { id: "cloud-server" });
  await agentOf(den, after);
  expect(await refusal(greet(den.url, { kind: "connect", ...before }))).toBe(
    "SnakeDen doesn't know this machine. Add it again in SnakeDen.",
  );
});

test("a recorded greeting is worth nothing in another connection", async () => {
  const den = start();
  const identity = await joinDen(den);
  const first = await dial(den.url);
  const { nonce } = await first.json();
  const recorded = greetingFor(nonce, { kind: "connect", ...identity });
  first.send(JSON.stringify(recorded.message));
  expect((await first.json()).type).toBe("welcome");

  const second = await dial(den.url);
  await second.json();
  second.send(JSON.stringify(recorded.message));
  expect((await second.json()).type).toBe("refused");
  await second.closed;
});

test("nobody can speak for another machine", async () => {
  const den = start();
  const cloud = await joinDen(den);
  const home = await joinDen(den, { name: "Home server" });
  const attempts = {
    "another machine": { ...cloud, machineId: "home-server" },
    "another key": { ...home, keys: cloud.keys },
    "another den": { ...cloud, denKey: newKeyPair().publicKey },
    "a machine that doesn't exist": { ...cloud, machineId: "nothing" },
  };
  for (const [what, identity] of Object.entries(attempts)) {
    expect([
      what,
      await refusal(greet(den.url, { kind: "connect", ...identity })),
    ]).toEqual([
      what,
      "SnakeDen doesn't know this machine. Add it again in SnakeDen.",
    ]);
  }
});

test("a command with another den's key is refused and stays unused", async () => {
  const den = start();
  const { key, denKey } = await invited(den);
  const keys = newKeyPair();
  const wanted = { kind: "join", key, keys, denKey } as const;
  expect(
    await refusal(
      greet(den.url, { ...wanted, denKey: newKeyPair().publicKey }),
    ),
  ).toStartWith("The keys don't fit together.");
  expect(await refusal(greet(den.url, wanted))).toBe("accepted");
});

test("someone in the middle can't swap a key", async () => {
  const den = start();
  const { key, denKey } = await invited(den);
  const keys = newKeyPair();
  const socket = await dial(den.url);
  const { nonce } = await socket.json();
  const { message } = greetingFor(nonce, { kind: "join", key, keys, denKey });
  socket.send(
    JSON.stringify({ ...message, publicKey: newKeyPair().publicKey }),
  );
  expect((await socket.json()).type).toBe("refused");
  expect(den.machines.entries).toEqual([]);

  // The other way round, whoever answers has only keys of its own.
  const thief = start();
  await invited(thief);
  await expect(
    greet(thief.url, { kind: "join", key, keys, denKey }),
  ).rejects.toThrow();
});

test("a sealed message that isn't the next one ends the connection", async () => {
  const log = spyOn(console, "error").mockImplementation(() => {});
  const den = start();
  const identity = await joinDen(den);
  const alive = { type: "alive" } as const;
  type Line = Awaited<ReturnType<typeof agentOf>>;
  const attacks: Record<string, (line: Line) => string[]> = {
    changed: ({ seal }) => [seal.close(alive).replace("alive", "abide")],
    repeated: ({ seal }) => Array(2).fill(seal.close(alive)),
    skipped: ({ seal }) => [seal.close(alive), seal.close(alive)].slice(1),
    reordered: ({ seal }) => [seal.close(alive), seal.close(alive)].reverse(),
    unsealed: () => [JSON.stringify(alive)],
    "not JSON": () => ["alive"],
    "of another connection": () => [stolen],
    malformed: ({ seal }) => [
      seal.close({
        type: "report",
        report: { ...reportOf(), disks: "all of them" },
      }),
    ],
    "for the other side": ({ seal }) => [seal.close({ type: "heard" })],
    "with another start of the machine": ({ seal }) => [
      seal.close({ type: "report", report: reportOf({ bootId: bootB }) }),
    ],
  };
  const before = await agentOf(den, identity);
  const stolen = before.seal.close(alive);
  for (const [what, attack] of Object.entries(attacks)) {
    const line = await agentOf(den, identity);
    for (const text of attack(line)) line.socket.send(text);
    await until(line.socket.isClosed, `the end after a message ${what}`);
  }
  const good = await agentOf(den, identity);
  good.send(alive);
  good.tell({ system: "AlmaLinux 11" });
  await until(
    () => den.machine("cloud-server")?.system?.name === "AlmaLinux 11",
  );
  log.mockRestore();
});

test("what the den says doesn't count when it comes back to the den", async () => {
  const log = spyOn(console, "error").mockImplementation(() => {});
  const den = start();
  const identity = await joinDen(den);
  const line = await greet(den.url, { kind: "connect", ...identity });
  line.send({ type: "report", report: reportOf() });
  // The first message of each side has the same number.
  const heard = await line.socket.next();
  const other = await greet(den.url, { kind: "connect", ...identity });
  other.socket.send(heard);
  await other.socket.closed;
  log.mockRestore();
});

test("a stranger has four places, and a new connection takes the oldest one", async () => {
  const den = start({ pace: { greetingMs: 400 } });
  await invited(den);
  const large = await dial(den.url, "192.0.2.1");
  await large.next();
  large.send(JSON.stringify({ type: "join", junk: "x".repeat(5000) }));
  await large.closed;

  const other = await dial(den.url, "192.0.2.2");
  await other.next();
  const some = [];
  for (let i = 0; i < 6; i++) {
    const one = await dial(den.url, "192.0.2.1");
    expect((await one.json()).type).toBe("hello");
    some.push(one);
  }
  await Promise.all(some.slice(0, 2).map((one) => one.closed));
  expect([...some.slice(2), other].map((one) => one.isClosed())).toEqual(
    Array(5).fill(false),
  );
  await Promise.all([...some, other].map((one) => one.closed));
});

test("when all places are full, a machine still gets in", async () => {
  const den = start({ pace: { greetingMs: 2000 } });
  const identity = await joinDen(den);
  const all = [];
  for (let i = 0; i < 256; i++) {
    const one = await dial(den.url, `198.51.${i}.1`);
    await one.next();
    all.push(one);
  }
  await agentOf(den, identity);
  await all[0]!.closed;
  await Bun.sleep(20);
  expect(all.filter((one) => one.isClosed())).toHaveLength(1);
  for (const one of all) one.close();
});

test("a line that says nothing sealed is closed, and one with signs of life isn't", async () => {
  const den = start({ pace: { silentMs: 150 } });
  const identity = await joinDen(den);
  const line = await agentOf(den, identity);
  for (let i = 0; i < 6; i++) {
    await Bun.sleep(50);
    line.send({ type: "alive" });
  }
  expect(line.socket.isClosed()).toBe(false);
  await line.socket.closed;
  await untilState(
    den,
    ({ connections }) =>
      connections.find(({ id }) => id === "agent:cloud-server")?.state ===
      "failed",
  );
  expect(den.connection("cloud-server")?.problem).toBe(
    "SnakeDen's program on Cloud server doesn't answer. If it stays that way, restart the machine by hand.",
  );
  // What it said stays on screen.
  expect(den.machine("cloud-server")?.system).toBeDefined();
});

test("a program that is one version ahead stays connected", async () => {
  expect(sharedProtocol(protocolVersion + 1)).toBe(protocolVersion);
  expect(sharedProtocol(oldestProtocol - 1)).toBeUndefined();
  const den = start();
  const identity = await joinDen(den);
  const line = await agentOf(den, identity);
  line.socket.send(
    line.seal.close({ type: "something-new", more: 1 } as never),
  );
  line.tell({ system: "AlmaLinux 12" });
  await until(
    () => den.machine("cloud-server")?.system?.name === "AlmaLinux 12",
  );
  expect(line.socket.isClosed()).toBe(false);
});

test("a machine that says too much is cut off", async () => {
  const log = spyOn(console, "error").mockImplementation(() => {});
  const den = start();
  const identity = await joinDen(den);
  const line = await greet(den.url, { kind: "connect", ...identity });
  for (let i = 0; i < 210; i++) line.send({ type: "alive" });
  await line.socket.closed;

  // Connecting again doesn't give it another two hundred.
  const next = await greet(den.url, { kind: "connect", ...identity });
  next.send({ type: "alive" });
  // A line that only stays silent ends much later.
  await Promise.race([next.socket.closed, Bun.sleep(1000)]);
  expect(next.socket.isClosed()).toBe(true);
  log.mockRestore();
});

test("neither the database nor the log has a key that opens something", async () => {
  const log = spyOn(console, "error").mockImplementation(() => {});
  const den = start();
  const { key } = await invited(den, "Other server");
  const identity = await joinDen(den);
  const socket = await dial(den.url);
  await socket.next();
  socket.send(`{"type":"join","protocol":1,"key":"${key}"}`);
  await socket.closed;

  const { privateKey } = JSON.parse(
    readFileSync(join(den.folder, "den-key.json"), "utf8"),
  );
  den.database.run("PRAGMA wal_checkpoint(TRUNCATE)");
  const files = readdirSync(den.folder).filter((one) =>
    one.startsWith("snakeden.sqlite"),
  );
  const stored = files
    .map((one) => readFileSync(join(den.folder, one), "latin1"))
    .join("");
  // The search itself works.
  expect(stored).toContain(identity.keys.publicKey);
  const logged = JSON.stringify(log.mock.calls);
  for (const secret of [key, privateKey, identity.keys.privateKey]) {
    expect(stored).not.toContain(secret);
    expect(logged).not.toContain(secret);
  }
  log.mockRestore();
});
