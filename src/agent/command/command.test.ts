import { afterEach, beforeEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Access } from "../access.ts";
import { TestMachine, wiki } from "../apps/test-machine.ts";
import { Usage } from "../join.ts";
import { socketIn, startLocalServer } from "../local.ts";
import { fakeBackups } from "../backups/fake-backups.ts";
import { MachineApps } from "../machine-apps.ts";
import { MachineBackups } from "../machine-backups.ts";
import { TestMachine as PretendMachine } from "../machine/test-machine.ts";
import { OwnMachine } from "../own-machine.ts";
import { readMain } from "../read-main.ts";
import { type Machine, Requests } from "../requests.ts";
import { run } from "../run.ts";
import { JobStore } from "../store.ts";
import { Client } from "./client.ts";
import { composeCommand } from "./compose.ts";
import type { MachineLook, MachineState } from "../machine/types.ts";
import { runServiceCommand } from "./index.ts";

const job = `name = "Wiki"
ports = ["53/udp"]
[[job]]
name = "Clean up"
service = "clean"
schedule = "0 4 * * *"
`;

const changedFiles = [
  { id: "a", path: "/etc/hosts", kind: "changed" as const, canShow: true },
  {
    id: "b",
    path: "/etc/passwd",
    kind: "changed" as const,
    note: "Users: bob",
  },
];
let home: TestMachine;
let machine: PretendMachine;
let runtimeFolder: string;
let stops: (() => unknown)[];
/** What a machine with Debian says more than others. */
let debian: Pick<MachineState, "trial"> & Pick<MachineLook, "isOnlyShown">;
beforeEach(() => {
  home = new TestMachine();
  machine = new PretendMachine();
  runtimeFolder = join(home.folder, "run");
  stops = [];
  debian = {};
});
afterEach(async () => {
  for (const stop of stops.reverse()) await stop();
  home.remove();
  await machine.remove();
});

/** Everything of the service that the command line needs. There is no den. */
async function startService() {
  const stopping = new AbortController();
  const access = new Access(home.root);
  access.update({ repo: { url: "https://git.example.com/sam/config.git" } });
  const seal = () => ({
    ...{ run, root: home.root, machine: "home" },
    ...{ keyFile: "", temporary: runtimeFolder },
  });
  const apps = new MachineApps({
    access,
    makeEngine: () => home.start(),
    readMain: () => readMain(run, home.root, "home"),
    seal,
    restoreApp: (request, step) => backups.restoreApp(request, step),
    tell() {},
    runByItself: async () => true,
    timing: { tellMs: 1 },
    checked: () => own.lookAgain(),
  });
  const own = new OwnMachine({
    folder: home.root,
    readFiles: async () => ({ toml: machine.toml, secrets: machine.secrets }),
    makeSettings: (readConfig) => {
      const settings = machine.settings({ readConfig });
      const { isOnlyShown } = debian;
      return {
        ...settings,
        look: async () => ({
          ...(await settings.look()),
          ...(isOnlyShown && { isOnlyShown }),
        }),
        state: async () => ({
          ...(await settings.state()),
          ...(debian.trial && { trial: debian.trial }),
        }),
        keep: async () => void (debian = {}),
      };
    },
    tell() {},
  });
  await own.recover();
  await own.lookAgain();
  const backups = new MachineBackups({
    ...{ run, root: home.root, machine: "home", seal },
    makeBackups: (files) =>
      fakeBackups({
        ...{ root: home.root, store: join(home.folder, "copies") },
        files: async () => ({
          ...(await files()),
          secrets: "BACKUP_PASSWORD=ENC[]",
        }),
        engine: {
          list: () => apps.list(),
          restoreData: (...given) => apps.requireEngine().restoreData(...given),
        },
      }),
    tell() {},
  });
  const requests = new Requests({
    jobs: new JobStore(home.root),
    runner: { start: async () => {}, isRunning: async () => false },
    machine: {
      ...{ apps, own, backups },
      downloads: { hold: async () => () => {} },
    } as unknown as Machine,
    tell() {},
    finished: async () => {
      await apps.tellNow();
      await own.tellNow();
      await backups.tellNow();
    },
    timing: { watchMs: 2 },
  });
  await Bun.$`mkdir -p ${runtimeFolder}`;
  const server = startLocalServer(runtimeFolder, {
    ...{ apps, own, backups, requests },
    changedFiles: { list: async () => changedFiles },
    usage: {
      readOnce: async () => ({ apps: [{ app: "wiki", memoryBytes: 1000 }] }),
    },
  });
  await apps.start(stopping.signal);
  await requests.settle();
  await backups.tellNow();
  void requests.watch(stopping.signal);
  stops.push(
    () => stopping.abort(),
    () => server.stop(),
  );
}

async function snakeden(command: string) {
  const [name = "", ...values] = command.split(" ");
  const said = { out: [] as string[], error: [] as string[] };
  const code = await runServiceCommand(name, values, {
    client: new Client(runtimeFolder),
    terminal: {
      out: (text) => said.out.push(text),
      error: (text) => said.error.push(text),
    },
  });
  return { code, out: said.out.join("\n"), error: said.error.join("\n") };
}

test("installs, stops, starts and updates apps without a den", async () => {
  home.repo.save("wiki", wiki("1", { "app.toml": job }));
  await startService();
  expect(statSync(socketIn(runtimeFolder)).mode & 0o777).toBe(0o600);

  expect((await snakeden("check")).out).toContain("web: wiki:1.0 (new)");
  expect((await snakeden("apps")).out).toContain("wiki  Not installed");
  const installed = await snakeden("update wiki");
  expect(installed).toMatchObject({ code: 0, out: "wiki is updated." });
  expect(installed.error).toContain("Downloading images");
  expect((await snakeden("check")).out).toBe("Everything runs as Git has it.");
  expect((await snakeden("update wiki")).out).toBe("wiki is up to date.");

  const { out } = await snakeden("apps");
  expect(out.split("\n")[0]).toBe("APP   STATE    VERSION  MEMORY  DATA");
  expect(out.split("\n")[1]).toStartWith("wiki  Running  1.0      1 kB");
  expect(out.split("\n").every((line) => line.length <= 80)).toBe(true);

  await snakeden("stop wiki");
  expect(home.docker.running.has("wiki")).toBe(false);
  expect((await snakeden("start wiki")).out).toBe("wiki runs.");
  expect((await snakeden("restart wiki --json")).out).toMatch(
    /^\{.*"status":"succeeded".*\}$/,
  );
  await expect(snakeden("stop photos")).rejects.toThrow(
    "This machine has no app called photos",
  );
});

test("a version that fails is taken back, and the exit code says so", async () => {
  home.repo.save("wiki", wiki("1"));
  await startService();
  await snakeden("update wiki");
  home.repo.save("wiki", wiki("2-crashes"));
  const failed = await snakeden("update wiki");
  expect(failed.code).toBe(1);
  expect(failed.error).toContain("The version before runs again");
  expect((await snakeden("check")).out).toContain("Tried just now.");
  home.repo.save("wiki", wiki("3"));
  await snakeden("update wiki");

  const list = await snakeden("undo wiki");
  const id = /^(\S+)\s+just now\s+wiki:1\.0/m.exec(list.out)?.[1];
  expect(id).toBeString();
  expect(await snakeden(`undo wiki ${id}`)).toMatchObject({ code: 0 });
  expect(home.data("wiki")).toBe("1\n");
  await expect(snakeden("undo wiki 1234")).rejects.toThrow("no earlier state");
});

test("shows automations and logs", async () => {
  home.repo.save("wiki", wiki("1", { "app.toml": job }));
  await startService();
  await snakeden("update wiki");
  expect((await snakeden("jobs")).out).toMatch(
    /^wiki {2}clean {2}Never\s+in \d+ (hour|minute)s?$/m,
  );
  expect((await snakeden("run wiki clean")).out).toBe("clean is done.");
  expect((await snakeden("jobs")).out).toMatch(
    /^wiki {2}clean {2}Worked just now/m,
  );
  home.docker.codes.set("clean", 3);
  expect(await snakeden("run wiki clean")).toMatchObject({
    code: 1,
    error: expect.stringContaining("Exit code 3"),
  });

  expect((await snakeden("logs wiki")).out).toBe(
    "2026-01-01 00:00:00  wiki:1.0 says hello",
  );
  expect((await snakeden("logs wiki --job clean")).out).toContain(
    "clean did something",
  );
  const lines: string[] = [];
  const following = new Client(runtimeFolder).logs(
    { app: "wiki", follow: "1" },
    ({ text }) => void lines.push(text),
  );
  while (lines.length === 0) await Bun.sleep(5);
  expect(lines).toEqual(["wiki:1.0 says hello"]);
  for (const stop of stops.splice(0).reverse()) await stop();
  await following;
});

test("explains a wrong command, and what to do without the service", async () => {
  await expect(snakeden("apps")).rejects.toThrow("systemctl start");
  for (const wrong of ["start", "start a b", "logs wiki -n x", "apps --all"]) {
    await expect(snakeden(wrong)).rejects.toThrow(Usage);
  }
});

test("the socket takes nothing that isn't a command", async () => {
  await startService();
  const ask = (body: unknown) =>
    fetch("http://localhost/request", {
      ...{ method: "POST", body: JSON.stringify(body) },
      unix: socketIn(runtimeFolder),
    } as RequestInit);
  for (const wrong of [
    { kind: "restart", bootId: randomUUID() },
    { kind: "leave" },
    { kind: "deploy", app: "../etc", commit: "a".repeat(40) },
    { kind: "deploy", app: "wiki", commit: "main" },
    "deploy",
  ]) {
    expect((await ask(wrong)).ok).toBe(false);
  }
});

test("Docker Compose gets the files and variables of the app", async () => {
  const commit = home.repo.save("wiki", wiki("1"));
  await home.engine.deploy("wiki", commit);
  const environment = { PATH: "/bin", TERM: "xterm", PASSWORD: "wrong" };
  const options = { root: home.root, machine: "home", environment };
  const command = composeCommand(options, "wiki", ["ps", "--all"]);
  const { folder, data, secrets } = home.layout.app("wiki");
  expect(command.slice(-9)).toEqual([
    ...["wiki", "--project-directory", folder],
    ...["--file", join(folder, "compose.yaml")],
    ...["--env-file", join(secrets, ".env"), "ps", "--all"],
  ]);
  expect(command).toContain(`APP_DATA=${data}`);
  expect(command.join(" ")).not.toContain("wrong");
  expect(() => composeCommand(options, "../wiki", ["ps"])).toThrow(
    "isn't installed",
  );
});

test("shows what differs on the machine, applies it, and changes a VM", async () => {
  machine.addPool("tank", {
    ...{ "tank/photos": {}, "tank/vms": {} },
    "tank/vms/wiki": { type: "volume" },
  });
  machine.toml = `pools = ["tank"]
[network]
address = "192.0.2.10/24"
gateway = "192.0.2.1"
dns = []
bridge = "br0"
[ups]
shutdown_after = 300
[[group]]
name = "family"
gid = 1000
[[user]]
name = "sam"
uid = 1000
groups = ["family"]
[[snapshots]]
dataset = "tank/photos"
schedule = "0 3 * * *"
keep = 28
[[export]]
path = "/mnt/tank/photos"
client = "192.0.2.20"
user = "sam"
[[vm]]
name = "wiki"
cpus = 4
memory = "16GiB"
disk = "tank/vms/wiki"
mac = "02:00:00:12:34:56"
`;
  home.repo.save("wiki", wiki("1"));
  await startService();
  const before = await snakeden("machine");
  expect(before.out).toContain('Git has changes for this machine. "snakeden');
  expect(before.out).toContain("  Keep snapshots of tank/photos\n");
  expect((await snakeden("check")).out).toStartWith("Git has ");

  const applied = await snakeden("apply");
  expect(applied).toMatchObject({
    ...{ code: 0, out: "This machine is as Git has it now." },
  });
  expect(applied.error).toContain("Add the VM wiki");
  const { out } = await snakeden("machine");
  expect(out).toStartWith("This machine is as Git has it.");
  expect(out).toContain("photos  /mnt/tank/photos  NFS   192.0.2.20  On");
  expect(out).toContain("tank/photos   28     Never");
  expect((await snakeden("apply")).out).toBe("This machine is as Git has it.");

  // An app has the same name.
  const { out: vms } = await snakeden("vms");
  expect(vms.split("\n")[1]).toBe(
    "wiki  Running  4        16 GiB  Starts with the machine",
  );
  expect((await snakeden("vm stop wiki")).out).toBe("wiki is shut down.");
  expect(machine.instances.get("wiki")?.status).toBe("Stopped");
  expect((await snakeden("vms")).out).toContain("wiki  Stopped");
  expect((await snakeden("vm start wiki")).out).toBe("wiki runs.");
  await expect(snakeden("vm start other")).rejects.toThrow("no VM called");
  await expect(snakeden("vm delete wiki")).rejects.toThrow(Usage);
});

test("shows what differs on Debian, and keeps changes that are on trial", async () => {
  debian = {
    isOnlyShown: true,
    trial: {
      titles: ["Turn off SSH sign-in with a password"],
      until: new Date(Date.now() + 5 * 60_000).toISOString(),
    },
  };
  machine.addPool("tank", {});
  machine.toml = 'pools = ["tank", "other"]\n';
  await startService();
  const { out } = await snakeden("machine");
  expect(out).toContain("Turn off SSH sign-in with a password");
  expect(out).toContain('run "snakeden keep"');
  expect((await snakeden("keep")).code).toBe(0);
  expect((await snakeden("machine")).out).not.toContain("snakeden keep");
  await expect(snakeden("keep")).rejects.toThrow("No changes are waiting");
});

test("a pool that somebody has just opened counts right away", async () => {
  machine.addPool("tank", {});
  machine.toml = 'pools = ["tank", "usb"]\n';
  await startService();
  const missing = "The pool usb is missing. Check that its disks";
  expect((await snakeden("machine")).out).toContain(missing);
  machine.addPool("usb", {});
  expect((await snakeden("apply")).out).not.toContain(missing);
});

test("a machine that can't be changed says why", async () => {
  machine.toml = '[[export]]\npath = "/tmp"\n';
  await startService();
  expect((await snakeden("machine")).out).toContain("machine.toml has a");
  await expect(snakeden("apply")).rejects.toThrow("machine.toml has a mistake");
});

test("backs up, lists the backups, and restores one", async () => {
  const target = (name: string) => `[[backup.target]]
name = "${name}"
kind = "folder"
path = "/mnt/tank/${name}"
schedule = "0 3 * * *"
`;
  home.repo.write("home/machine.toml", `pools = ["tank"]\n${target("Vault")}`);
  home.repo.save("wiki", wiki("1"));
  await startService();
  await snakeden("update wiki");
  const before = await snakeden("backups");
  expect(before.out).toMatch(/Vault +Never/);
  expect(before.out).toContain("Without a backup: wiki");
  expect((await snakeden("backups wiki")).out).toBe("wiki has no backups.");

  const data = join(home.layout.app("wiki").data, "note");
  writeFileSync(data, "first");
  expect((await snakeden("backup")).out).toBe(
    "Everything is backed up to Vault.",
  );
  expect((await snakeden("backups")).out).not.toContain("Without");
  writeFileSync(data, "second");
  const { out } = await snakeden("backups wiki");
  expect(out).toContain("00000001  just now  Vault");
  await expect(snakeden("restore wiki 99")).rejects.toThrow("no backup called");
  const restored = await snakeden("restore wiki 0000");
  expect(restored).toMatchObject({ code: 0 });
  expect(readFileSync(data, "utf8")).toBe("first");
  expect((await snakeden("undo wiki")).out).toContain("just now");

  // One that misses something needs another word.
  writeFileSync(join(home.layout.app("wiki").data, "incomplete"), "");
  await snakeden("backup vault");
  const refused = await snakeden("restore wiki 00000002");
  expect(refused).toMatchObject({ code: 1 });
  expect(refused.error).toContain("One file is missing in it.");
  expect(refused.error).toEndWith("add --anyway.");
  expect((await snakeden("restore wiki 00000002 --anyway")).code).toBe(0);
  await expect(snakeden("backup nowhere")).rejects.toThrow('these: "Vault"');
  expect((await snakeden("restore --all Vault")).code).toBe(0);
  await expect(snakeden("restore")).rejects.toThrow(Usage);
});

test("what somebody has changed by hand is listed", async () => {
  await startService();
  const words = await snakeden("changes");
  expect(words.out).toContain("Changed  /etc/passwd  Users: bob");
  expect(words.out).toContain("/usr/etc");
  const { out } = await snakeden("changes --json");
  expect(JSON.parse(out)).toMatchObject([
    { path: "/etc/hosts", kind: "changed" },
    { note: "Users: bob" },
  ]);
});
