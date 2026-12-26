// The whole of setup with a real den, the real service of a machine and real Git, but in ordinary folders:
// Docker, Tailscale and the certificate are pretended. scripts/setup-test.ts has real ones.
import { $ } from "bun";
import type { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join as joinPath } from "node:path";
import { checkRepo } from "../../config/check-repo.ts";
import { readFolder } from "../../config/read-folder.ts";
import { MachineList } from "../../core/machine-list.ts";
import { readSettings } from "../../core/settings.ts";
import type { DenState } from "../../core/types.ts";
import { machineCare } from "../../drivers/agent/index.ts";
import { start } from "../../start.ts";
import { Access } from "../access.ts";
import { ageKeyOf } from "../age-key.ts";
import { Client } from "../command/client.ts";
import { readEnv } from "../docker/env-file.ts";
import { join } from "../join.ts";
import { run as realRun, type Run } from "../run.ts";
import { Store } from "../store.ts";
import { AgentProblem } from "../system.ts";
import {
  allRights,
  emptyRepository,
  pretendCloudflare,
  pretendGithub,
  type PretendRecord,
  type Rights,
  serveHosts,
} from "./fake-hosts.ts";
import { installApp } from "./apps.ts";
import { encryptValues } from "./encrypt.ts";
import { setUp } from "./index.ts";
import type { Ask } from "./terminal.ts";

const domain = "example.org";
const address = "100.64.0.7";
const repo = "someone/config";
const tokens = {
  write: "pretend-write-token",
  read: "pretend-read-token",
  images: "pretend-images-token",
  cloudflare: "pretend-cloudflare-token",
};
const password = `a long $password 'with' "quotes" \\n #1`;
const answers = {
  SNAKEDEN_REPO: repo,
  SNAKEDEN_REPO_TOKEN: tokens.write,
  SNAKEDEN_READ_TOKEN: tokens.read,
  SNAKEDEN_IMAGES_TOKEN: tokens.images,
  SNAKEDEN_MACHINE: "Home server",
  SNAKEDEN_DOMAIN: domain,
  SNAKEDEN_CLOUDFLARE_TOKEN: tokens.cloudflare,
  SNAKEDEN_PASSWORD: password,
};
const hasSops = Bun.which("sops") !== null;

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean();
});

/** GitHub, Cloudflare and the machines of one person. */
async function newWorld() {
  const folder = mkdtempSync(joinPath(tmpdir(), "whole-setup-"));
  cleanups.push(async () => rmSync(folder, { recursive: true, force: true }));
  const records: PretendRecord[] = [];
  const bare = joinPath(folder, `git/${repo}.git`);
  await emptyRepository(bare);
  /** What GitHub accepts. */
  const rights: Record<string, Rights> = {
    [tokens.write]: allRights,
    [tokens.read]: { contents: "read" },
    [tokens.images]: { login: "Someone", scopes: "read:packages" },
  };
  /** The same for Cloudflare. */
  const cloudflare: Record<string, "edit"> = { [tokens.cloudflare]: "edit" };
  const served = serveHosts(
    pretendGithub({ folder: joinPath(folder, "git"), tokens: rights }),
    pretendCloudflare({
      ...{ domain, records },
      tokens: cloudflare,
    }),
  );
  cleanups.push(served.stop);
  const files = async () => {
    const copy = mkdtempSync(joinPath(folder, "copy-"));
    await $`git clone -q ${bare} ${copy}`.quiet();
    return await readFolder(copy);
  };
  return { ...{ folder, records, bare, files, rights, cloudflare }, ...served };
}
type World = Awaited<ReturnType<typeof newWorld>>;

/** What the den tells its machines, from the settings that setup has written. */
function accessFrom(root: string) {
  const path = joinPath(root, "secrets/snakeden/.env");
  const { GITHUB_MACHINES_TOKEN: token } = readEnv(readFileSync(path, "utf8"));
  return { repo: { url: `https://github.com/${repo}.git`, token } };
}

/** Runs the den on a machine for as long as Docker there says so. */
function denOn(root: string, fixedPort?: number) {
  let port = fixedPort;
  if (port === undefined) {
    const free = Bun.serve({ port: 0, fetch: () => new Response() });
    port = free.port;
    void free.stop(true);
  }
  const origin = `http://localhost:${port}`;
  const data = joinPath(root, "apps/snakeden");
  /** The pretended Docker looks at it. */
  const runs = joinPath(root, "snakeden-runs");
  let den: ReturnType<typeof start> | undefined;
  let running: string | undefined;

  const look = async () => {
    let now: string | undefined;
    try {
      const { running } = JSON.parse(
        readFileSync(joinPath(root, "docker.json"), "utf8"),
      ) as { running: [string, { id: string; startedAt?: string }[]][] };
      const container = new Map(running).get("snakeden")?.[0];
      now = container && `${container.id} ${container.startedAt}`;
    } catch {
      return;
    }
    if (now === running) return;
    running = now;
    await den?.stop();
    den = undefined;
    rmSync(runs, { force: true });
    if (!now) return;
    const settings = {
      ...readSettings({
        ...{ DEN_URL: origin, DEN_PASSWORD: password, DEN_DATA: data },
        ...{ DEN_SESSION_KEY: "k".repeat(32), PORT: String(port) },
      }),
      port: port!,
    };
    writeFileSync(runs, "");
    den = start(
      settings,
      (database: Database) => {
        const machines = new MachineList();
        const { url, dataFolder } = settings;
        return {
          ...{ machines, drivers: [] },
          describeImage: async (image) => ({ image, volumes: [], ports: [] }),
          ...machineCare(
            {
              ...{ database, dataFolder, url, machines, repo },
              agentFolder: joinPath(root, "programs"),
              access: accessFrom(root),
            },
            { pace: { lookMs: 20, askMs: 300, reportEveryMs: 1 } },
          ),
        };
      },
      {},
    );
  };
  let isOver = false;
  const looking = (async () => {
    while (!isOver) {
      await look();
      await Bun.sleep(20);
    }
  })();

  const post = (path: string, body: unknown, cookie = "") =>
    fetch(origin + path, {
      ...{ method: "POST", headers: { origin, cookie } },
      body: JSON.stringify(body),
    });
  async function logIn(): Promise<string> {
    const end = Date.now() + 10_000;
    let answer: Response | undefined;
    // Docker may be starting the den again right now.
    while (!answer) {
      answer = await post("/api/login", { password }).catch((error) => {
        if (Date.now() > end) throw error;
        return undefined;
      });
      if (!answer) await Bun.sleep(50);
    }
    expect(answer.status).toBeLessThan(300);
    return answer.headers.get("set-cookie")!.split(";")[0]!;
  }
  return {
    origin,
    port,
    async invite(name: string | { id: string }): Promise<string> {
      const body = typeof name === "string" ? { name } : name;
      const answer = await post("/api/machines/invite", body, await logIn());
      return ((await answer.json()) as { command: string }).command;
    },
    /** What a browser sees, as soon as it shows what is looked for. */
    async until(fits: (state: DenState) => boolean): Promise<DenState> {
      const cookie = await logIn();
      const end = Date.now() + 10_000;
      for (;;) {
        const response = await fetch(`${origin}/api/events`, {
          headers: { cookie },
        });
        let text = "";
        for await (const part of response.body!) {
          text += new TextDecoder().decode(part);
          if (text.includes("\n\n")) break;
        }
        const state = JSON.parse(/^data: (.*)$/m.exec(text)![1]!) as DenState;
        if (fits(state)) return state;
        if (Date.now() > end) {
          throw new Error(
            JSON.stringify({ apps: state.apps, machines: state.machines }),
          );
        }
        await Bun.sleep(50);
      }
    },
    async stop() {
      isOver = true;
      await looking;
      await den?.stop();
      rmSync(runs, { force: true });
    },
  };
}

/** A machine on which nothing was done yet. */
function newMachine(
  world: World,
  root = mkdtempSync(joinPath(world.folder, "machine-")),
  /** Where the den is, for a machine without its own. */
  denAt?: string,
  /** A restored den can take over the address of the one that was lost. */
  denPort?: number,
) {
  const den = denOn(root, denPort);
  const log = joinPath(root, "../agent.log");
  let agent: Bun.Subprocess | undefined;
  let isSignedIn = false;
  const service = {
    async stop() {
      agent?.kill();
      await agent?.exited;
      agent = undefined;
      rmSync(joinPath(root, "connected"), { force: true });
    },
    async restart() {
      await this.stop();
      if (!existsSync(joinPath(root, "state.json"))) return;
      agent = Bun.spawn(
        [
          ...[
            process.execPath,
            joinPath(import.meta.dir, "../test-service.ts"),
          ],
          ...[root, "named by the den"],
        ],
        {
          env: {
            ...process.env,
            ...{ DEN_AT: denAt ?? den.origin, GIT_AT: world.hosts.git },
          },
          ...{ stdout: Bun.file(log), stderr: "ignore" },
        },
      );
    },
    install: () => service.restart(),
    isRunning: async () => agent !== undefined,
    async isConnected() {
      for (let i = 0; i < 8; i++) {
        const file = Bun.file(joinPath(root, "connected"));
        if ((await file.exists()) && (await file.text())) return true;
        await Bun.sleep(25);
      }
      return false;
    },
  };
  cleanups.push(async () => {
    await den.stop();
    await service.stop();
  });

  const commands: string[] = [];
  /** Called before each line that setup says, and after each command. */
  let atPoint: (name: string) => void = () => {};
  const run: Run = async (command, options) => {
    commands.push(command.join(" "));
    const answer = await pretend(command, options);
    // Without the folders, whose names are never the same.
    const words = command.filter((one) => !/^\/|^-/.test(one));
    atPoint(`After: ${words.slice(0, 2).join(" ")}`);
    return answer;
  };
  const pretend: Run = async (command, options) => {
    const [program, verb] = command;
    const nothing = { code: 0, out: "", error: "" };
    if (program === "timedatectl") return nothing;
    if (program === "docker") {
      return verb === "pull" ? nothing : { ...nothing, out: "[]" };
    }
    if (program !== "tailscale") return await realRun(command, options);
    if (verb === "up") {
      options?.onLine?.("\thttps://login.tailscale.com/a/pretend");
      isSignedIn = true;
      return nothing;
    }
    const status = isSignedIn
      ? { BackendState: "Running", Self: { TailscaleIPs: [address] } }
      : { BackendState: "NeedsLogin" };
    return { ...nothing, out: JSON.stringify(status) };
  };
  const said: string[] = [];
  return {
    ...{ root, den, service, commands, said },
    apps: () => new Client(joinPath(root, "run")).requireState(),
    /** Runs setup. `until` can throw to end it there, like Ctrl+C or a power failure. */
    async setUp({
      environment = {},
      again = false,
      ask,
      until = () => {},
    }: {
      environment?: Record<string, string>;
      again?: boolean;
      ask?: Ask;
      until?: (point: string) => void;
    } = {}): Promise<number> {
      atPoint = until;
      const store = new Store(root);
      return await setUp({
        ...{ run, root, store, service, ask, again, environment },
        temporary: joinPath(root, "memory"),
        access: new Access(root),
        client: new Client(joinPath(root, "run")),
        async join(_, key) {
          await join(denAt!, key, { store, service });
        },
        say(line) {
          said.push(line);
          until(line);
        },
        yes: true,
        forTests: {
          ...{ hosts: world.hosts, cloudflareApi: world.cloudflareApi },
          ...{ image: "ghcr.io/juandelpueblo/snakeden:0.1.1" },
          ...{ denUser: process.getuid!(), check: async () => [] },
          isTrusted: async () => existsSync(joinPath(root, "traefik")),
        },
      });
    },
  };
}
type TestMachine = ReturnType<typeof newMachine>;

const hasApps =
  (...names: string[]) =>
  ({ apps }: DenState) =>
    apps
      .map(({ id }) => id)
      .sort()
      .join() === names.map((name) => `home-server/${name}`).join() &&
    apps.every(({ state }) => state === "running");

/** Makes a key as a person without a terminal does, and saves it. */
async function newKey(): Promise<string> {
  const { newAgeKey } = await import("../age-key.ts");
  return newAgeKey().privateKey;
}

/** Runs setup again and again, and ends it once at each point where it has not been ended before. */
async function interruptEverywhere(
  machine: TestMachine,
  options: Parameters<TestMachine["setUp"]>[0],
): Promise<string[]> {
  const seen = new Set<string>();
  for (let runs = 0; runs < 200; runs++) {
    let isKilled = false;
    try {
      const code = await machine.setUp({
        ...options,
        until(point) {
          if (seen.has(point)) return;
          seen.add(point);
          isKilled = true;
          throw new Error("Interrupted");
        },
      });
      expect(code).toBe(0);
      return [...seen];
    } catch (error) {
      // Some parts of setup turn an error into a sentence.
      if (!isKilled) throw error;
    }
  }
  throw new Error(`It never ends. ${[...seen].join("\n")}`);
}

test.skipIf(!hasSops)(
  "a new machine gets a den that knows it, and a second run changes nothing",
  async () => {
    const world = await newWorld();
    const machine = newMachine(world);
    const key = await newKey();
    const environment = { ...answers, SNAKEDEN_KEY: key };
    expect(await machine.setUp({ environment })).toBe(0);

    const state = await machine.den.until(hasApps("snakeden", "traefik"));
    expect(state.machines.map(({ id, name }) => [id, name])).toEqual([
      ["home-server", "Home server"],
    ]);
    const files = await world.files();
    expect(checkRepo(files)).toEqual([]);
    expect([...files.keys()].sort()).toEqual([
      ".sops.yaml",
      ...["home-server/machine.toml", "home-server/secrets.env"],
      ...["app.toml", "compose.yaml", "secrets.env", "traefik.yaml"].map(
        (name) => `home-server/snakeden/${name}`,
      ),
      ...["app.toml", "compose.yaml", "secrets.env", "traefik.yaml"].map(
        (name) => `home-server/traefik/${name}`,
      ),
    ]);
    expect(world.records).toMatchObject([
      { type: "A", name: `den.${domain}`, content: address },
    ]);
    // The agent has decrypted what setup has encrypted, letter by letter.
    const values = readEnv(
      readFileSync(joinPath(machine.root, "secrets/snakeden/.env"), "utf8"),
    );
    expect(values).toMatchObject({
      DEN_PASSWORD: password,
      GITHUB_TOKEN: tokens.write,
      GITHUB_MACHINES_TOKEN: tokens.read,
    });

    // The answers are gone, and nothing secret is where it doesn't belong.
    expect(existsSync(joinPath(machine.root, "setup.env"))).toBe(false);
    const visible = [
      ...[...files.values(), ...machine.said, ...machine.commands],
      readFileSync(joinPath(machine.root, "../agent.log"), "utf8"),
    ].join("\n");
    for (const secret of [...Object.values(tokens), password, key]) {
      expect(visible).not.toContain(secret);
    }
    for (const name of ["age.key", "state.json", "repo-token", "access.json"]) {
      const { mode } = statSync(joinPath(machine.root, name));
      expect([name, mode & 0o777]).toEqual([name, 0o600]);
    }

    const everything = () =>
      ["state.json", "access.json", "age.key", "docker.json"].map((name) =>
        readFileSync(joinPath(machine.root, name), "utf8"),
      );
    const before = everything();
    machine.commands.length = 0;
    expect(await machine.setUp({ environment })).toBe(0);
    expect(machine.said.at(-1)).toContain("set up and connected already");
    expect(machine.commands).toEqual([]);
    expect(everything()).toEqual(before);
  },
  60_000,
);

test.skipIf(!hasSops)(
  "setup can be interrupted everywhere, and then goes on",
  async () => {
    const world = await newWorld();
    const machine = newMachine(world);
    const environment = { ...answers, SNAKEDEN_KEY: await newKey() };
    const points = await interruptEverywhere(machine, { environment });
    for (const title of [
      "Set the time zone",
      "Keep the key",
      "Write the files",
      "Let den.example.org lead",
      "Introduce this machine",
      "Let this machine read",
      "Start SnakeDen's program",
      "Start Traefik",
      "Start SnakeDen",
    ]) {
      // The time zone and the connection can be right already.
      if (title === "Set the time zone") continue;
      expect(points.some((point) => point.startsWith(title))).toBe(true);
    }
    expect(points.length).toBeGreaterThan(20);
    await machine.den.until(hasApps("snakeden", "traefik"));
    const log = await $`git -C ${world.bare} log --format=%s main`.text();
    expect(log).toBe("Add home-server, the first machine\n");
    expect(world.records).toHaveLength(1);
  },
  120_000,
);

/** Somebody changes files in the repo. */
async function push(world: World, files: Record<string, string>) {
  const copy = mkdtempSync(joinPath(world.folder, "copy-"));
  await $`git clone -q ${world.bare} ${copy}`.quiet();
  for (const [path, text] of Object.entries(files)) {
    await Bun.write(joinPath(copy, path), text);
  }
  await $`git add . && git -c user.name=Test -c user.email=test@example.com commit -qm "Change something" && git push -q origin main`
    .cwd(copy)
    .quiet();
}

/** Somebody adds apps that keep something. */
const addApps = (world: World, images: Record<string, string>) =>
  push(
    world,
    Object.fromEntries(
      Object.entries(images).map(([app, image]) => [
        `home-server/${app}/compose.yaml`,
        `services:
  ${app}:
    image: ${image}
    restart: unless-stopped
    volumes: ["\${APP_DATA}:/data"]
`,
      ]),
    ),
  );
const addNotes = (world: World) =>
  addApps(world, { notes: "example/notes:1.0.0" });

test.skipIf(!hasSops)(
  "a machine that was installed again comes back with its data",
  async () => {
    const world = await newWorld();
    const first = newMachine(world);
    const key = await newKey();
    await first.setUp({ environment: { ...answers, SNAKEDEN_KEY: key } });
    await addNotes(world);
    await first.service.stop();
    await first.den.stop();

    // A new system disk, with only the data of the apps from before.
    const second = newMachine(world);
    renameSync(joinPath(first.root, "apps"), joinPath(second.root, "apps"));
    mkdirSync(joinPath(second.root, "apps/notes"));
    writeFileSync(joinPath(second.root, "apps/notes/page"), "mine");
    world.records[0]!.content = "100.64.0.99";
    const environment = {
      SNAKEDEN_REPO: repo,
      SNAKEDEN_READ_TOKEN: tokens.read,
      SNAKEDEN_KEY: key,
    };
    const refused = second.setUp({ environment, again: true });
    await expect(refused).rejects.toThrow("leads somewhere else");
    await interruptEverywhere(second, {
      environment: { ...environment, SNAKEDEN_CHANGE_DNS: "yes" },
      again: true,
    });
    await second.den.until(hasApps("notes", "snakeden", "traefik"));
    expect(world.records).toMatchObject([{ content: address }]);
    const page = joinPath(second.root, "apps/notes/page");
    expect(readFileSync(page, "utf8")).toBe("mine");
  },
  120_000,
);

test.skipIf(!hasSops)(
  "apps whose data is gone wait for it",
  async () => {
    const world = await newWorld();
    const first = newMachine(world);
    const key = await newKey();
    await first.setUp({ environment: { ...answers, SNAKEDEN_KEY: key } });
    await addNotes(world);
    await first.service.stop();
    await first.den.stop();

    const second = newMachine(world);
    const environment = {
      SNAKEDEN_REPO: repo,
      SNAKEDEN_READ_TOKEN: tokens.read,
      SNAKEDEN_KEY: key,
    };
    await expect(second.setUp({ environment, again: true })).rejects.toThrow(
      "SNAKEDEN_RESTORE=no snakeden setup --again",
    );
    expect(
      existsSync(joinPath(second.root, "apps/snakeden/den-key.json")),
    ).toBe(false);
    await expect(
      second.setUp({
        environment: { ...environment, SNAKEDEN_RESTORE: "no" },
        again: true,
        until: at("Introduce this machine"),
      }),
    ).rejects.toThrow("Interrupted");
    expect(await second.setUp({ again: true })).toBe(0);
    expect(existsSync(joinPath(second.root, "setup.env"))).toBe(false);
    expect(second.said.join("\n")).toContain("wait for their data: notes");
    const { apps } = await second.apps();
    expect(apps.apps.find(({ id }) => id === "notes")?.state).toBe("missing");
    expect(existsSync(joinPath(second.root, "apps/notes"))).toBe(false);
  },
  60_000,
);

test.skipIf(!hasSops)(
  "apps whose data is gone come back from a backup, and those with data keep it",
  async () => {
    const world = await newWorld();
    const first = newMachine(world);
    const key = await newKey();
    await first.setUp({ environment: { ...answers, SNAKEDEN_KEY: key } });
    await addApps(world, {
      notes: "example/notes:1.0.0",
      films: "example/films:1.0.0",
      newer: "example/newer:1.0.0",
    });
    const { publicKey } = ageKeyOf(key)!;
    const values = { BACKUP_PASSWORD: "only for tests, and very long" };
    const memory = joinPath(world.folder, "memory");
    const secrets = await encryptValues(realRun, memory, publicKey, values);
    const atticKey = await newKey();
    const rules = (await world.files()).get(".sops.yaml")!;
    const { addKey } = await import("../../config/add-key.ts");
    await push(world, {
      ".sops.yaml": addKey(rules, "attic", ageKeyOf(atticKey)!.publicKey)!,
      "attic/machine.toml": "",
      "home-server/machine.toml": `pools = ["tank"]
[[backup.target]]
name = "Vault"
kind = "folder"
path = "/mnt/tank/backups"
schedule = "0 3 * * *"
`,
      "home-server/backup.env": secrets,
    });
    // A second machine joins and trusts the den before the den is lost.
    const attic = newMachine(world, undefined, first.den.origin);
    const command = await first.den.invite("Attic");
    await attic.setUp({
      again: true,
      environment: {
        SNAKEDEN_REPO: repo,
        SNAKEDEN_READ_TOKEN: tokens.read,
        SNAKEDEN_KEY: atticKey,
        SNAKEDEN_COMMAND: command,
      },
    });
    await first.den.until(({ machines }) =>
      machines.some(({ id, online }) => id === "attic" && online === true),
    );
    const atticState = () =>
      ["state.json", "state.copy.json", "age.key", "access.json"].map((name) =>
        readFileSync(joinPath(attic.root, name), "utf8"),
      );
    const atticBefore = atticState();

    const client = new Client(joinPath(first.root, "run"));
    for (const app of ["notes", "films"]) {
      await installApp(client, app, () => {});
      writeFileSync(joinPath(first.root, `apps/${app}/page`), "from a backup");
    }
    const { status } = await client.request({
      ...{ kind: "back-up", target: "Vault" },
    });
    expect(status).toBe("succeeded");
    await first.service.stop();
    await first.den.stop();
    for (let i = 0; i < 100 && (await attic.service.isConnected()); i++) {
      await Bun.sleep(50);
    }
    expect(await attic.service.isConnected()).toBe(false);
    const denPort = first.den.port;
    const denKey: unknown = JSON.parse(
      readFileSync(joinPath(first.root, "apps/snakeden/den-key.json"), "utf8"),
    );

    // The lost den comes back at the same address, with its data from the backup.
    const second = newMachine(world, undefined, undefined, denPort);
    renameSync(joinPath(first.root, "copies"), joinPath(second.root, "copies"));
    mkdirSync(joinPath(second.root, "apps/films"), { recursive: true });
    writeFileSync(joinPath(second.root, "apps/films/page"), "newer");
    const environment = {
      SNAKEDEN_REPO: repo,
      SNAKEDEN_READ_TOKEN: tokens.read,
      SNAKEDEN_KEY: key,
      SNAKEDEN_RESTORE: "Vault",
    };
    expect(await second.setUp({ environment, again: true })).toBe(0);
    const pageOf = (app: string) =>
      readFileSync(joinPath(second.root, `apps/${app}/page`), "utf8");
    expect(pageOf("notes")).toBe("from a backup");
    expect(pageOf("films")).toBe("newer");
    // The den is the one from before, so its other machines and the phones still know it.
    const keyOfDen = (machine: TestMachine) =>
      readFileSync(
        joinPath(machine.root, "apps/snakeden/den-key.json"),
        "utf8",
      );
    expect(JSON.parse(keyOfDen(second))).toEqual(denKey);
    // The already-joined machine reconnects with its old keys, without a new command.
    const state = await second.den.until(
      ({ machines }) =>
        machines.length === 2 &&
        machines.every(({ online }) => online === true) &&
        machines.some(({ id }) => id === "attic"),
    );
    expect(
      state.machines.map(({ id, name }) => `${id}:${name}`).sort(),
    ).toEqual(["attic:Attic", "home-server:Home server"]);
    expect(atticState()).toEqual(atticBefore);
    attic.commands.length = 0;
    attic.said.length = 0;
    expect(await attic.setUp()).toBe(0);
    expect(attic.said.at(-1)).toContain("set up and connected already");
    expect(attic.commands).toEqual([]);
    expect(atticState()).toEqual(atticBefore);
    // Nobody has ever made a backup of this one.
    expect(second.said.join("\n")).toContain("wait for their data: newer");
  },
  120_000,
);

test.skipIf(!hasSops)(
  "setup stops when the main SnakeDen cannot be restored, and starts fresh only on purpose",
  async () => {
    const world = await newWorld();
    const first = newMachine(world);
    const key = await newKey();
    await first.setUp({ environment: { ...answers, SNAKEDEN_KEY: key } });
    const { publicKey } = ageKeyOf(key)!;
    const values = { BACKUP_PASSWORD: "only for tests, and very long" };
    const memory = joinPath(world.folder, "memory");
    const secrets = await encryptValues(realRun, memory, publicKey, values);
    await push(world, {
      "home-server/machine.toml": `[[backup.target]]
name = "Vault"
kind = "folder"
path = "/mnt/tank/backups"
schedule = "0 3 * * *"
`,
      "home-server/backup.env": secrets,
    });
    const client = new Client(joinPath(first.root, "run"));
    await first.den.until(hasApps("snakeden", "traefik"));
    // Makes the service read the new backup settings before the backup runs.
    await installApp(client, "snakeden", () => {});
    const { status } = await client.request({
      ...{ kind: "back-up", target: "Vault" },
    });
    expect(status).toBe("succeeded");
    const denKey = readFileSync(
      joinPath(first.root, "apps/snakeden/den-key.json"),
      "utf8",
    );
    await first.service.stop();
    await first.den.stop();

    // The target has backups of the other apps, but none of SnakeDen itself.
    const index = joinPath(first.root, "copies/index.json");
    const kept = JSON.parse(readFileSync(index, "utf8")) as {
      item: { kind: string; app?: string };
    }[];
    expect(
      kept.some(({ item }) => item.kind === "app" && item.app === "snakeden"),
    ).toBe(true);
    writeFileSync(
      index,
      JSON.stringify(
        kept.filter(
          ({ item }) => !(item.kind === "app" && item.app === "snakeden"),
        ),
      ),
    );

    const second = newMachine(world);
    renameSync(joinPath(first.root, "copies"), joinPath(second.root, "copies"));
    const environment = {
      SNAKEDEN_REPO: repo,
      SNAKEDEN_READ_TOKEN: tokens.read,
      SNAKEDEN_KEY: key,
      SNAKEDEN_RESTORE: "Vault",
    };
    const refusal = await second
      .setUp({ environment, again: true })
      .catch((error: Error) => error);
    expect(refusal).toBeInstanceOf(AgentProblem);
    expect((refusal as Error).message).toContain(
      'The main den couldn\'t be restored from "Vault"',
    );
    expect((refusal as Error).message).toContain(
      "SNAKEDEN_RESTORE=no snakeden setup --again",
    );

    // No new SnakeDen was started, and no new identity was left behind.
    expect(
      existsSync(joinPath(second.root, "apps/snakeden/snakeden.sqlite")),
    ).toBe(false);
    expect(
      existsSync(joinPath(second.root, "apps/snakeden/den-key.json")),
    ).toBe(false);
    expect(
      existsSync(joinPath(second.root, "apps/snakeden/own-machine.json")),
    ).toBe(false);
    expect(existsSync(joinPath(second.root, "state.json"))).toBe(false);
    const dockerFile = joinPath(second.root, "docker.json");
    const running = existsSync(dockerFile)
      ? (
          JSON.parse(readFileSync(dockerFile, "utf8")) as {
            running: [string, unknown][];
          }
        ).running
      : [];
    expect(running.map(([name]) => name)).not.toContain("snakeden");
    const saved = readFileSync(joinPath(second.root, "setup.env"), "utf8");
    expect(saved).not.toContain("SNAKEDEN_RESTORE=");
    expect(saved).not.toContain("SNAKEDEN_START_EMPTY=");

    // A plain rerun still tries the restore, and doesn't start a new SnakeDen.
    const retry = await second
      .setUp({ again: true })
      .catch((error: Error) => error);
    expect(retry).toBeInstanceOf(AgentProblem);
    expect((retry as Error).message).toContain(
      "SNAKEDEN_RESTORE=no snakeden setup --again",
    );
    expect(existsSync(joinPath(second.root, "state.json"))).toBe(false);

    // Declining the prompt must not turn a later retry into a fresh start.
    await expect(
      second.setUp({
        again: true,
        ask: async (question) => {
          expect(question).toContain("Restore from");
          return "no";
        },
      }),
    ).rejects.toThrow("SNAKEDEN_RESTORE=no snakeden setup --again");
    expect(
      readFileSync(joinPath(second.root, "setup.env"), "utf8"),
    ).not.toContain("SNAKEDEN_RESTORE=");
    expect(existsSync(joinPath(second.root, "state.json"))).toBe(false);

    // Only a deliberate rerun without restore starts a new SnakeDen.
    expect(
      await second.setUp({
        environment: { ...environment, SNAKEDEN_RESTORE: "no" },
        again: true,
      }),
    ).toBe(0);
    await second.den.until(hasApps("snakeden", "traefik"));
    const freshKey = readFileSync(
      joinPath(second.root, "apps/snakeden/den-key.json"),
      "utf8",
    );
    expect(freshKey).not.toBe(denKey);
    expect(existsSync(joinPath(second.root, "setup.env"))).toBe(false);
  },
  60_000,
);

test.skipIf(!hasSops)(
  "a machine whose den runs elsewhere asks for the command",
  async () => {
    const world = await newWorld();
    const home = newMachine(world);
    await home.setUp({
      environment: { ...answers, SNAKEDEN_KEY: await newKey() },
    });
    // The second machine, as "Add machine" and a person leave it in the repo.
    const { addKey } = await import("../../config/add-key.ts");
    const key = await newKey();
    const copy = mkdtempSync(joinPath(world.folder, "copy-"));
    await $`git clone -q ${world.bare} ${copy}`.quiet();
    const sops = joinPath(copy, ".sops.yaml");
    const rules = readFileSync(sops, "utf8");
    writeFileSync(sops, addKey(rules, "attic", ageKeyOf(key)!.publicKey)!);
    mkdirSync(joinPath(copy, "attic/films"), { recursive: true });
    writeFileSync(joinPath(copy, "attic/machine.toml"), "");
    writeFileSync(
      joinPath(copy, "attic/films/compose.yaml"),
      "services: { films: { image: 'example/films:1.0.0', restart: always } }\n",
    );
    await $`git add . && git -c user.name=Test -c user.email=test@example.com commit -qm "Add attic" && git push -q origin main`
      .cwd(copy)
      .quiet();

    const attic = newMachine(world, undefined, home.den.origin);
    const environment = {
      SNAKEDEN_REPO: repo,
      SNAKEDEN_READ_TOKEN: tokens.read,
      SNAKEDEN_KEY: key,
    };
    await expect(attic.setUp({ environment, again: true })).rejects.toThrow(
      "SNAKEDEN_COMMAND",
    );
    const command = await home.den.invite("Attic");
    const withCommand = { ...environment, SNAKEDEN_COMMAND: command };
    expect(await attic.setUp({ environment: withCommand, again: true })).toBe(
      0,
    );
    await home.den.until(({ apps }) =>
      apps.some(({ id, state }) => id === "attic/films" && state === "running"),
    );
  },
  60_000,
);

test.skipIf(!hasSops)(
  "a person answers the questions, and proves that the key is saved",
  async () => {
    const world = await newWorld();
    const machine = newMachine(world);
    const questions: string[] = [];
    let shown = "";
    const write = process.stdout.write.bind(process.stdout);
    const typed: [string, string | (() => string)][] = [
      ["before?", ""],
      ["The config repo", "someone/confgi"],
      ["The token that can write", tokens.write],
      ["The config repo [someone/confgi]", repo],
      ["The token that can write", tokens.read],
      ["The token that can write", tokens.write],
      ["The token that can only read", tokens.write],
      ["The token that can only read", tokens.read],
      ["private images", ""],
      ["A name for this machine", "Home server"],
      ["Your time zone", "Nowhere"],
      ["Your time zone", ""],
      ["Your domain", domain],
      ["The Cloudflare token", "wrong"],
      ["The Cloudflare token", tokens.cloudflare],
      ["The address", "a.b.example.org"],
      ["The address", ""],
      ["A password", ""],
      ["Press Enter to see it", ""],
      ["when you have saved it", ""],
      ["Type the last 6", "nothing"],
      ["Press Enter to see it", ""],
      ["when you have saved it", ""],
      ["Type the last 6", () => keyIn(shown).slice(-6)],
    ];
    const keyIn = (text: string) => /AGE-SECRET-KEY-1[A-Z0-9]+/.exec(text)![0];
    const ask: Ask = async (question) => {
      questions.push(question);
      const [expected, answer] = typed.shift() ?? ["nothing more", ""];
      if (!question.includes(expected)) {
        throw new Error(`Asked "${question}", but expected "${expected}"`);
      }
      return typeof answer === "string" ? answer : answer();
    };
    process.stdout.write = ((text: string) => {
      shown += text;
      return true;
    }) as typeof process.stdout.write;
    try {
      expect(await machine.setUp({ ask })).toBe(0);
    } finally {
      process.stdout.write = write;
    }
    expect(typed).toEqual([]);
    const said = machine.said.join("\n");
    expect(said).toContain("https://login.tailscale.com/a/pretend");
    expect(said).toContain("lacks a permission for someone/config");
    expect(said).toContain("Every machine gets this token");
    // Only on the page that disappears.
    expect(said).not.toContain(keyIn(shown));
    const saved = readFileSync(joinPath(machine.root, "age.key"), "utf8");
    expect(saved).toContain(keyIn(shown));
    const [made] = /[a-z2-9]{5}(-[a-z2-9]{5}){3}/.exec(said)!;
    const env = readFileSync(
      joinPath(machine.root, "secrets/snakeden/.env"),
      "utf8",
    );
    expect(env).toContain(made);
    expect(readdirSync(machine.root)).not.toContain("setup.env");
  },
  60_000,
);

test.skipIf(!hasSops)(
  "tokens that have ended are replaced, and nothing else changes",
  async () => {
    const world = await newWorld();
    const machine = newMachine(world);
    const environment = { ...answers, SNAKEDEN_KEY: await newKey() };
    await machine.setUp({ environment });
    const { rights } = world;
    const env = joinPath(machine.root, "secrets/snakeden/.env");
    const before = readEnv(readFileSync(env, "utf8"));
    delete rights[tokens.write];
    delete rights[tokens.read];
    Object.assign(rights, {
      "new-w": allRights,
      "new-r": { contents: "read" },
    });

    // Without the new ones, it says which.
    await expect(machine.setUp()).rejects.toThrow("- SNAKEDEN_REPO_TOKEN: ");
    const fresh = {
      SNAKEDEN_REPO_TOKEN: "new-w",
      SNAKEDEN_READ_TOKEN: "new-r",
    };
    // Killed after the push, it doesn't push again.
    const stop = machine.setUp({
      environment: fresh,
      until(point) {
        if (point === "Give it to SnakeDen") throw new Error("Interrupted");
      },
    });
    await expect(stop).rejects.toThrow("Interrupted");
    expect(await machine.setUp()).toBe(0);
    expect(readEnv(readFileSync(env, "utf8"))).toEqual({
      ...before,
      ...{ GITHUB_TOKEN: "new-w", GITHUB_MACHINES_TOKEN: "new-r" },
    });
    expect(readFileSync(joinPath(machine.root, "repo-token"), "utf8")).toBe(
      "new-r",
    );
    const log = await $`git -C ${world.bare} log --format=%s main`.text();
    expect(log.split("\n")[0]).toBe("Replace tokens");
    expect(log.trim().split("\n")).toHaveLength(2);
    expect(readdirSync(machine.root)).not.toContain("renew.env");
    await machine.den.until(hasApps("snakeden", "traefik"));
    expect(await machine.setUp()).toBe(0);
    expect(machine.said.at(-1)).toContain("set up and connected already");
  },
  60_000,
);

/** What an app runs with. */
const secretsOn = (machine: TestMachine, app: string) =>
  readEnv(readFileSync(joinPath(machine.root, `secrets/${app}/.env`), "utf8"));
const tokenOn = (machine: TestMachine) =>
  readFileSync(joinPath(machine.root, "repo-token"), "utf8");
/** Ends setup when it says this. */
const at = (title: string) => (point: string) => {
  if (point.startsWith(title)) throw new Error("Interrupted");
};
const commitsIn = async (world: World) =>
  (await $`git -C ${world.bare} log --format=%s main`.text())
    .trim()
    .split("\n");

test.skipIf(!hasSops)(
  "only the token of the machines has ended, and the den goes on with the old one for a while",
  async () => {
    const world = await newWorld();
    const machine = newMachine(world);
    const key = await newKey();
    await machine.setUp({ environment: { ...answers, SNAKEDEN_KEY: key } });
    await machine.den.until(hasApps("snakeden", "traefik"));
    delete world.rights[tokens.read];
    world.rights["new-r"] = { contents: "read" };
    // The service begins anew, and the den tells it the old token once more.
    const environment = { SNAKEDEN_READ_TOKEN: "new-r" };
    await expect(
      machine.setUp({ environment, until: at("Save the new tokens") }),
    ).rejects.toThrow("Interrupted");
    await machine.service.restart();
    for (let i = 0; !(await machine.service.isConnected()); i++) {
      expect(i).toBeLessThan(50);
    }
    await Bun.sleep(200);
    expect(tokenOn(machine)).toBe("new-r");
    expect(await machine.setUp()).toBe(0);
    expect(secretsOn(machine, "snakeden")).toMatchObject({
      ...{ GITHUB_TOKEN: tokens.write, GITHUB_MACHINES_TOKEN: "new-r" },
    });
    await machine.den.until(hasApps("snakeden", "traefik"));
    // From now on, the den decides again.
    for (let i = 0; i < 100; i++) {
      const access = readFileSync(joinPath(machine.root, "access.json"));
      if (!access.includes("oldToken")) return;
      await Bun.sleep(50);
    }
    throw new Error("The machine still doesn't listen to the den.");
  },
  60_000,
);

test.skipIf(!hasSops)(
  "a machine comes back although all tokens from before have ended",
  async () => {
    const world = await newWorld();
    const first = newMachine(world);
    const key = await newKey();
    await first.setUp({ environment: { ...answers, SNAKEDEN_KEY: key } });
    await addNotes(world);
    await first.service.stop();
    await first.den.stop();
    delete world.rights[tokens.read];
    delete world.rights[tokens.write];
    delete world.cloudflare[tokens.cloudflare];
    Object.assign(world.rights, { "new-w": allRights });
    world.rights["new-r"] = { contents: "read" };
    world.cloudflare["new-cf"] = "edit";

    const second = newMachine(world);
    mkdirSync(joinPath(second.root, "apps/notes"), { recursive: true });
    const environment: Record<string, string> = {
      SNAKEDEN_REPO: repo,
      SNAKEDEN_READ_TOKEN: "new-r",
      SNAKEDEN_KEY: key,
      SNAKEDEN_RESTORE: "no",
    };
    for (const [name, value] of [
      ["SNAKEDEN_CLOUDFLARE_TOKEN", "new-cf"],
      ["SNAKEDEN_REPO_TOKEN", "new-w"],
    ] as const) {
      await expect(second.setUp({ environment, again: true })).rejects.toThrow(
        name,
      );
      environment[name] = value;
    }
    expect(await second.setUp({ environment, again: true })).toBe(0);
    await second.den.until(hasApps("notes", "snakeden", "traefik"));
    expect(secretsOn(second, "traefik")).toEqual({
      CF_DNS_API_TOKEN: "new-cf",
    });
    expect(secretsOn(second, "snakeden")).toMatchObject({
      ...{ GITHUB_TOKEN: "new-w", GITHUB_MACHINES_TOKEN: "new-r" },
      DEN_PASSWORD: password,
    });
  },
  60_000,
);

test.skipIf(!hasSops).each([
  ["Let den.example.org", "before anything runs"],
  ["Start Traefik", "after the machine has its keys"],
])(
  'answers can be given anew after "%s", %s',
  async (point) => {
    const world = await newWorld();
    const machine = newMachine(world);
    const { SNAKEDEN_PASSWORD: _, ...others } = answers;
    const environment = { ...others, SNAKEDEN_KEY: await newKey() };
    await expect(
      machine.setUp({ environment, until: at(point) }),
    ).rejects.toThrow("Interrupted");
    const kept = joinPath(machine.root, "setup.env");
    const [, made] = /MADE_PASSWORD=(.*)/.exec(readFileSync(kept, "utf8"))!;
    rmSync(kept);
    machine.said.length = 0;

    // Everything is another one now, and somebody uses the address.
    delete world.rights[tokens.read];
    delete world.rights[tokens.write];
    delete world.cloudflare[tokens.cloudflare];
    Object.assign(world.rights, { "new-w": allRights });
    world.rights["new-r"] = { contents: "read" };
    world.cloudflare["new-cf"] = "edit";
    const name = `den.${domain}`;
    const other = { id: "z", name, type: "A", content: "203.0.113.5" };
    world.records.splice(0, 9, other);
    const next = {
      ...environment,
      SNAKEDEN_REPO_TOKEN: "new-w",
      SNAKEDEN_READ_TOKEN: "new-r",
      SNAKEDEN_CLOUDFLARE_TOKEN: "new-cf",
      SNAKEDEN_ADDRESS: `panel.${domain}`,
    };
    await expect(machine.setUp({ environment: next })).rejects.toThrow(
      "den.example.org leads somewhere else",
    );
    expect(world.records).toEqual([other]);
    const agreed = { ...next, SNAKEDEN_CHANGE_DNS: "yes" };
    expect(await machine.setUp({ environment: agreed })).toBe(0);

    await machine.den.until(hasApps("snakeden", "traefik"));
    expect(world.records).toMatchObject([{ name, content: address }]);
    expect(secretsOn(machine, "traefik")).toEqual({
      CF_DNS_API_TOKEN: "new-cf",
    });
    expect(secretsOn(machine, "snakeden")).toMatchObject({
      ...{ GITHUB_TOKEN: "new-w", GITHUB_MACHINES_TOKEN: "new-r" },
      DEN_PASSWORD: made,
    });
    const said = machine.said.join("\n");
    expect(said).toContain("SnakeDen stays at den.example.org");
    expect(said).toContain("DEN_PASSWORD in ");
    expect(await commitsIn(world)).toEqual([
      ...["Correct home-server", "Add home-server, the first machine"],
    ]);
  },
  60_000,
);

test.skipIf(!hasSops)(
  "deleting the answers near the end doesn't leave setup stuck",
  async () => {
    const machine = newMachine(await newWorld());
    const environment = { ...answers, SNAKEDEN_KEY: await newKey() };
    await expect(
      machine.setUp({ environment, until: at("Start Traefik") }),
    ).rejects.toThrow("Interrupted");
    rmSync(joinPath(machine.root, "setup.env"));
    // Nothing is known anymore, so it asks.
    await expect(machine.setUp()).rejects.toThrow("SNAKEDEN_REPO: ");
    expect(await machine.setUp({ environment })).toBe(0);
    await machine.den.until(hasApps("snakeden", "traefik"));
  },
  60_000,
);

test.skipIf(!hasSops)(
  "damaged keys of the machine are replaced without a question",
  async () => {
    const world = await newWorld();
    const machine = newMachine(world);
    const environment = { ...answers, SNAKEDEN_KEY: await newKey() };
    await machine.setUp({ environment });
    await machine.den.until(hasApps("snakeden", "traefik"));
    for (const name of ["state.json", "state.copy.json"]) {
      writeFileSync(joinPath(machine.root, name), "");
    }
    await machine.service.stop();
    expect(await machine.setUp()).toBe(0);
    await machine.den.until(hasApps("snakeden", "traefik"));
    expect(await commitsIn(world)).toHaveLength(1);
  },
  60_000,
);

test("what is missing is told at once, and nothing happens", async () => {
  const world = await newWorld();
  const machine = newMachine(world);
  const problem = await machine
    .setUp({ environment: { SNAKEDEN_REPO: repo } })
    .catch((error: Error) => error);
  expect(problem).toBeInstanceOf(AgentProblem);
  for (const name of ["REPO_TOKEN", "READ_TOKEN", "MACHINE", "DOMAIN", "KEY"]) {
    expect((problem as Error).message).toContain(`- SNAKEDEN_${name}: `);
  }
  expect(existsSync(joinPath(machine.root, "state.json"))).toBe(false);
});
