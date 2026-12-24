import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { DenState, Operation } from "./core/types.ts";
import type { ShareOptions } from "./features/storage/share-options.ts";
import type { VmOptions, VmSettings } from "./features/vms/vm-options.ts";
import { machineId, wholeSystem, type WholeSystem } from "./whole-system.ts";

const testWithSops = test.skipIf(!Bun.which("sops"));
const toml = `# My server
pools = ["tank"] # the big one

[network]
address = "192.0.2.10/24"
gateway = "192.0.2.1"
dns = []
bridge = "br0"

# For the children
[[group]]
name = "family"
gid = 1000
`;
const key = `ssh-ed25519 ${"A".repeat(68)} sam@laptop`;
const vm = `${machineId}/web`;

let system: WholeSystem;
beforeAll(async () => {
  system = await wholeSystem({ [`${machineId}/machine.toml`]: toml });
  await system.join();
  system.startAgent();
  await system.until(
    ({ configSources: [one] }) => one?.changes.length,
    "the settings of the machine",
  );
}, 30_000);
afterAll(() => system.stop());

const steps = ({ steps }: Operation) => steps.map(({ title }) => title);
const machine = ({ machines }: DenState) =>
  machines.find(({ id }) => id === machineId)!;
const problemOf = async (answer: Response | Promise<Response>) =>
  ((await (await answer).json()) as { problem: string }).problem;
const inGit = async () => await system.github.file(`${machineId}/machine.toml`);
const wanted = {
  ...{ machine: machineId, name: "web", image: "debian-13", login: "sam" },
  ...{ keys: `# mine\n${key}\n`, cpus: 2, memory: 1.5, size: 20 },
  ...{ pool: "tank", autostart: true },
};

test("nothing is changed while something else waits that nobody has seen", async () => {
  expect(machine(await system.read()).canChange).toBe(true);
  const operation = await system.change("/api/vms/add", wanted);
  expect(operation).toMatchObject({
    status: "failed",
    problem:
      'Other changes are waiting for Home server. Apply those first, under "Config changes".',
  });
  expect(await inGit()).toBe(toml);
  const all = await system.applyAll();
  expect(await system.change("/api/config/apply", all)).toMatchObject({
    status: "succeeded",
  });
}, 40_000);

test("a VM is added from an image, with one commit that keeps the comments", async () => {
  const options = await system.get<VmOptions>(
    `/api/vms/options?machine=${machineId}`,
  );
  expect(options.pools).toEqual([
    { name: "tank", freeBytes: expect.any(Number) },
  ]);
  expect(options.images[0]).toEqual({
    ...{ id: "debian-13", name: "Debian 13", minSize: 4 },
  });
  expect(options).not.toHaveProperty("problem");

  for (const [more, problem] of [
    [{ keys: "" }, "Add an SSH key"],
    [{ keys: "-----BEGIN PRIVATE KEY-----" }, "You pasted the private key."],
    [{ name: "Web Server" }, "name"],
    [{ size: 0 }, "in whole GB."],
    [{ size: 20.5 }, "in whole GB."],
    [{ cpus: 0 }, "Use whole numbers above zero."],
    [{ image: "other" }, "Write one of these"],
    [{ pool: "nowhere/../tank" }, "has no pool"],
  ] as const) {
    const answer = await system.post("/api/vms/add", { ...wanted, ...more });
    expect([more, await problemOf(answer)]).toEqual([
      ...[more, expect.stringContaining(problem)],
    ]);
  }

  const added = await system.change("/api/vms/add", wanted);
  expect(added).toMatchObject({ status: "succeeded" });
  expect(steps(added)).toEqual([
    ...["Saving it in Git", "Waiting until Home server has it"],
    ...["Downloading Debian 13", "Add the VM web"],
    ...["Making a disk with 20 GB", "Writing Debian 13 to it", "Adding web"],
    "Starting web",
  ]);
  const text = await inGit();
  expect(text).toStartWith(toml.trimEnd());
  expect(text).toContain('disk = "tank/vms/web"');
  const state = await system.read();
  expect(state.vms).toMatchObject([
    { id: vm, state: "running", cpus: 2, memoryBytes: 1.5 * 2 ** 30 },
  ]);
  expect(state.configSources[0]!.changes).toEqual([]);
  expect(await problemOf(system.post("/api/vms/add", wanted))).toBe(
    "Another VM is named web.",
  );
}, 40_000);

test("its console is open in the browser, and for nobody else's page", async () => {
  const path = `/api/vms/console?id=${encodeURIComponent(vm)}&columns=90&rows=20`;
  const heard: string[] = [];
  const line = system.connect(path);
  line.binaryType = "arraybuffer";
  line.onmessage = ({ data }) =>
    heard.push(
      typeof data === "string" ? data : Buffer.from(data).toString("utf8"),
    );
  const until = async (text: string) => {
    const end = Date.now() + 10_000;
    while (!heard.join("").includes(text)) {
      if (Date.now() > end) throw new Error(`Not heard: ${heard.join("")}`);
      await Bun.sleep(10);
    }
  };
  await until("login: ");
  line.send(Buffer.from("sam\r"));
  await until("login: sam\r");
  line.send(JSON.stringify({ columns: 100, rows: 30 }));

  // The second one takes its place.
  const second = system.connect(path);
  await until("Somebody has opened this console somewhere else.");
  second.close();

  const closed = Promise.withResolvers<void>();
  const stranger = system.connect(path, "https://other.example.com");
  stranger.onopen = () => closed.reject(new Error("It was let in."));
  stranger.onclose = () => closed.resolve();
  await closed.promise;
  const plain = await fetch(system.origin + path);
  expect(plain.status).toBe(401);
}, 30_000);

test("a VM gets other settings, and its disk only grows", async () => {
  const query = new URLSearchParams({ id: vm });
  const now = await system.get<VmSettings>(`/api/vms/settings?${query}`);
  expect(now).toEqual({
    ...{ cpus: 2, memory: 1.5, diskBytes: 20e9, autostart: true },
    canGrow: true,
  });
  const smaller = { id: vm, cpus: 2, memory: 2, size: 10, autostart: true };
  expect(await problemOf(system.post("/api/vms/settings", smaller))).toBe(
    "Its disk has 20 GB, and a disk can't get smaller.",
  );
  const before = await inGit();
  const changed = await system.change("/api/vms/settings", {
    ...{ ...smaller, size: 40, autostart: false },
  });
  expect(changed).toMatchObject({ status: "succeeded" });
  expect(await inGit()).toBe(
    before
      .replace('"1536MiB"', '"2GiB"')
      .replace('"20GB"', '"40GB"')
      .replace(/(mac = .*\n)/, "$1autostart = false\n"),
  );
  // Saving the same again is done at once.
  const same = { ...smaller, size: 40, autostart: false };
  expect(await system.change("/api/vms/settings", same)).toMatchObject({
    ...{ status: "succeeded", steps: [] },
  });
  expect((await system.read()).vms[0]).toMatchObject({
    ...{ state: "running", startsWithMachine: false },
    memoryBytes: 2 * 2 ** 30,
  });
}, 30_000);

test("a VM goes back to how it was, and the state of now is saved first", async () => {
  const disk = join(system.agentFolder, "pretend/dev/zvol/tank/vms/web");
  const states = async () => (await system.read()).vms[0]!.states!;
  expect(await states()).toEqual([]);
  const saved = await system.change("/api/vms/save", { id: vm });
  expect(saved).toMatchObject({ status: "succeeded" });
  const [first] = await states();
  writeFileSync(disk, "Something");
  const body = { id: vm, state: first!.id };
  const back = await system.change("/api/vms/undo", body);
  expect(back).toMatchObject({ status: "succeeded" });
  expect(steps(back)).toEqual([
    ...["Shutting down web", "Taking a snapshot"],
    ...["Putting the snapshot back", "Starting web"],
  ]);
  expect(readFileSync(disk, "utf8")).toBe("Debian 13");
  expect(await states()).toMatchObject([{ isBeforeUndo: true }, first!]);
  expect(await system.change("/api/vms/delete-state", body)).toMatchObject({
    status: "succeeded",
  });
  expect(await problemOf(system.post("/api/vms/undo", body))).toBe(
    "This snapshot isn't there anymore.",
  );
}, 30_000);

test("a VM goes, and its disk stays until somebody wants it gone", async () => {
  const disk = join(system.agentFolder, "pretend/dev/zvol/tank/vms/web");
  const removed = await system.change("/api/vms/remove", { id: vm });
  expect(removed).toMatchObject({ status: "succeeded" });
  expect(steps(removed).at(-1)).toBe("Deleting web");
  expect((await system.read()).vms).toEqual([]);
  expect(readFileSync(disk, "utf8")).toBe("Debian 13");
  expect(await inGit()).toBe(toml);

  // A new one never starts from what the old one has left.
  await system.change("/api/vms/add", wanted);
  expect(await inGit()).toContain('disk = "tank/vms/web-2"');
  const gone = { id: vm, keepDisk: false, disk: "tank/vms/web-2" };
  const wrong = { ...gone, disk: "tank/vms/web" };
  expect(await problemOf(system.post("/api/vms/remove", wrong))).toContain(
    "web has another disk by now.",
  );
  expect(await system.change("/api/vms/remove", gone)).toMatchObject({
    status: "succeeded",
  });
  expect(existsSync(`${disk}-2`)).toBe(false);
  expect(existsSync(disk)).toBe(true);
}, 40_000);

test("a VM that the machine can't make is taken back, and hides nothing", async () => {
  // Something else has the name that the new disk has until it's complete.
  const place = join(system.agentFolder, "pretend/dev/zvol/tank/vms/db");
  mkdirSync(place, { recursive: true });
  const db = { ...wanted, name: "db" };
  const before = await inGit();
  const failed = await system.change("/api/vms/add", db);
  expect(failed.status).toBe("failed");
  expect(failed.problem).toEndWith(
    "Everything is as before, so you can try again.",
  );
  expect(steps(failed)).toContain("Taking it back");
  expect(await inGit()).toBe(before);
  const { vms, configSources } = await system.read();
  expect(vms).toEqual([]);
  expect(configSources[0]!.changes).toEqual([]);
  rmSync(place, { recursive: true });
  expect((await system.change("/api/vms/add", db)).status).toBe("succeeded");
}, 40_000);

test("two changes of one machine wait for each other", async () => {
  const settings = (name: string, cpus: number) => ({
    ...{ id: `${machineId}/${name}`, cpus, memory: 1.5, size: 20 },
    autostart: true,
  });
  await system.change("/api/vms/add", { ...wanted, name: "mail" });
  const both = await Promise.all([
    system.change("/api/vms/settings", settings("db", 3)),
    system.change("/api/vms/settings", settings("mail", 4)),
  ]);
  expect(both.map(({ status }) => status)).toEqual(["succeeded", "succeeded"]);
  const { vms } = await system.read();
  expect(vms.map(({ name, cpus }) => [name, cpus])).toEqual([
    ["db", 3],
    ["mail", 4],
  ]);
  await system.change("/api/vms/remove", { id: `${machineId}/mail` });
}, 40_000);

test("what somebody else pushes in between is never applied unseen", async () => {
  const text = await inGit();
  let isDone = false;
  system.github.intercept((name, goOn) => {
    if (isDone || !/git\/(ref|trees)/.test(name)) return undefined;
    isDone = true;
    return (async () => {
      const file = `${machineId}/machine.toml`;
      // Without the VM that runs.
      await system.github.push("main", { [file]: toml });
      return await goOn();
    })();
  });
  const refused = await system.change("/api/vms/add", {
    ...{ ...wanted, name: "late" },
  });
  system.github.intercept(() => undefined);
  expect(isDone).toBe(true);
  expect(refused.problem).toStartWith("Somebody has changed the settings");
  expect(await inGit()).toBe(toml);
  const { vms } = await system.read();
  expect(vms).toMatchObject([{ name: "db", state: "running" }]);
  await system.github.push("main", { [`${machineId}/machine.toml`]: text });
  await system.post("/api/config/check", { id: `agent:${machineId}` });
  await system.until(
    ({ configSources: [one] }) => one?.changes.length === 0,
    "Git as before",
  );
  await system.change("/api/vms/remove", { id: `${machineId}/db` });
}, 40_000);

testWithSops(
  "a folder is shared with a new person, and only the machine knows the password",
  async () => {
    const photos = {
      ...{ machine: machineId, kind: "smb", name: "Photos", users: ["sam"] },
      ...{ path: "/mnt/tank/photos/new", writers: ["sam"] },
    };
    const missing = await system.post("/api/shares/save", photos);
    expect(await problemOf(missing)).toBe("sam needs a password first.");
    const passwords = [{ name: "sam", password: "correct horse" }];
    const added = await system.change("/api/shares/save", {
      ...{ ...photos, passwords },
    });
    expect(added).toMatchObject({ status: "succeeded" });
    expect(steps(added)).toContain("Make the folder /mnt/tank/photos/new");
    const id = `${machineId}/share Photos`;
    expect((await system.read()).shares).toMatchObject([
      { id, clients: ["sam"], writers: ["sam"] },
    ]);
    const secrets = await system.github.file(`${machineId}/secrets.env`);
    expect(secrets).toContain("SHARE_PASSWORD_SAM=ENC[");
    expect(JSON.stringify(await system.read()) + system.agentLog())
      .not //
      .toContain("correct horse");

    const query = new URLSearchParams({ share: id });
    const { people, share, folders } = await system.get<ShareOptions>(
      `/api/shares/options?${query}`,
    );
    expect(people).toEqual([{ name: "sam", hasPassword: true }]);
    expect(share).toMatchObject({ kind: "smb", name: "Photos" });
    expect(folders).toContain("/mnt/tank/photos/new");

    // Only a new password, so machine.toml stays as it is.
    const next = [{ name: "sam", password: "battery staple" }];
    const changed = await system.change("/api/shares/save", {
      ...{ ...photos, id, passwords: next },
    });
    expect(changed).toMatchObject({ status: "succeeded" });
    expect(steps(changed)).toContain("Change the password of sam for shares");

    // Somebody new who can only read, and then the other way round.
    const both = { ...photos, id, users: ["sam", "kim"] };
    expect(await problemOf(system.post("/api/shares/save", both))).toBe(
      "kim needs a password first.",
    );
    const kim = [{ name: "kim", password: "purple monkey" }];
    expect(
      await system.change("/api/shares/save", { ...both, passwords: kim }),
    ).toMatchObject({ status: "succeeded" });
    expect((await system.read()).shares).toMatchObject([
      { id, clients: ["sam", "kim"], writers: ["sam"] },
    ]);
    const turned = await system.change("/api/shares/save", {
      ...{ ...both, writers: ["kim"] },
    });
    expect(turned).toMatchObject({ status: "succeeded" });
    expect((await system.read()).shares).toMatchObject([
      { id, clients: ["sam", "kim"], writers: ["kim"] },
    ]);
    expect(await inGit()).toContain(
      'users = ["sam", "kim"]\nwritable = ["kim"]\n',
    );
    // A page from before an update doesn't say who can write.
    const { writers: _, ...old } = both;
    const refused = await system.post("/api/shares/save", old);
    expect(refused.status).toBe(400);
    const strangers = { ...both, writers: ["max"] };
    expect((await system.post("/api/shares/save", strangers)).status).toBe(400);

    const nfs = {
      ...{ machine: machineId, kind: "nfs", path: "/mnt/tank/photos" },
      ...{ clients: ["192.0.2.20", "100.64.0.7"], user: "sam" },
      isWritable: false,
    };
    expect(await system.change("/api/shares/save", nfs)).toMatchObject({
      status: "succeeded",
    });
    expect(await system.change("/api/shares/remove", { id })).toMatchObject({
      status: "succeeded",
    });
    expect((await system.read()).shares).toMatchObject([
      {
        path: "/mnt/tank/photos",
        clients: ["192.0.2.20", "100.64.0.7"],
        writers: [],
      },
    ]);
  },
  60_000,
);
