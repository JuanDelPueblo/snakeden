/**
 * The real service in a process of its own, with a folder in place of the machine and a Docker that only
 * exists in a file. Tests start and kill it: bun src/agent/test-service.ts <folder> <repo> [join …]
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join as joinPath } from "node:path";
import { Access } from "./access.ts";
import { runAgent } from "./agent-process.ts";
import { keyFileIn, newAgeKey, readAgeKey, saveAgeKey } from "./age-key.ts";
import { fakeBackups } from "./backups/fake-backups.ts";
import { createAppEngine, type EngineOptions } from "./apps/engine.ts";
import { FakeDocker } from "./docker/fake-docker.ts";
import type { Project } from "./docker/types.ts";
import { join } from "./join.ts";
import { TestMachine } from "./machine/test-machine.ts";
import { createReporter } from "./report.ts";
import { type Run, run } from "./run.ts";
import { JobStore, Store } from "./store.ts";
import type { SystemUpdater } from "./system.ts";

const [folder = "", repoUrl = "", command, address = "", secret = ""] =
  process.argv.slice(2);
mkdirSync(folder, { recursive: true });
const inFolder = (name: string) => joinPath(folder, name);

/** Its containers and images are still there when the service starts again, as with the real one. */
class LastingDocker extends FakeDocker {
  private readonly file = inFolder("docker.json");

  constructor() {
    super();
    if (!existsSync(this.file)) return;
    const { running, images } = JSON.parse(readFileSync(this.file, "utf8"));
    this.running = new Map(running);
    for (const image of images) this.images.add(image);
  }

  override async up(project: Project): Promise<void> {
    // So that a test can end the process while the change is under way.
    while (existsSync(inFolder("wait"))) await Bun.sleep(10);
    try {
      await super.up(project);
    } finally {
      for (const one of this.running.get(project.name) ?? []) {
        if (Date.parse(one.startedAt!) > 0) continue;
        one.startedAt = new Date().toISOString();
      }
      this.save();
    }
  }

  override async runOnce(
    ...options: Parameters<FakeDocker["runOnce"]>
  ): Promise<number> {
    while (existsSync(inFolder("job-waits"))) await Bun.sleep(10);
    return await super.runOnce(...options);
  }

  override async down(project: string): Promise<void> {
    await super.down(project);
    this.save();
    // Docker waits until the program has ended, and only then may somebody copy its data.
    while (existsSync(inFolder(`${project}-runs`))) await Bun.sleep(5);
  }

  private save() {
    writeFileSync(
      this.file,
      JSON.stringify({ running: [...this.running], images: [...this.images] }),
    );
  }
}

/** Finds a den whose address only exists in the settings. */
class TestStore extends Store {
  override read() {
    const state = super.read();
    const at = process.env.DEN_AT;
    return state && at ? { ...state, addresses: [at], given: at } : state;
  }
  override saveAddresses(...values: Parameters<Store["saveAddresses"]>) {
    if (!process.env.DEN_AT) super.saveAddresses(...values);
  }
}

/** Finds GitHub elsewhere, for the repo that the den or setup has named. */
const gitAt = process.env.GIT_AT;
const runGit: Run = (command, options = {}) => {
  const move = (text: string) => text.replaceAll("https://github.com", gitAt!);
  const environment = Object.entries({
    ...options.environment,
    GIT_ALLOW_PROTOCOL: "http",
  }).map(([name, value]) => [name, move(value)]);
  return run(command[0] === "git" ? command.map(move) : command, {
    ...options,
    environment: Object.fromEntries(environment),
  });
};

const store = new TestStore(folder);
const updater: SystemUpdater = {
  findUpdates: async () => ({}),
  install: async () => {},
  restartNeededSince: async () => undefined,
  previous: async () => undefined,
  goBack: async () => {},
};
const options: Partial<EngineOptions> =
  process.env.REAL_DOCKER === undefined
    ? {
        docker: new LastingDocker(),
        // The disk of the computer that runs the tests may be busy with something else for a minute.
        run: async (command, options) =>
          command[0] === "sync"
            ? { code: 0, out: "", error: "" }
            : await (gitAt ? runGit : run)(command, options),
        firewall: { open: async () => {} },
        // Nothing listens there.
        traefik: { host: "127.0.0.1", port: 9 },
        timing: { limitMs: 50, crashingMs: -1, everyMs: 5, steadyMs: 0 },
      }
    : {
        socket: process.env.REAL_DOCKER,
        firewall: { open: async () => {} },
        timing: { crashingMs: 3000 },
      };

if (command === "join") {
  saveAgeKey(folder, newAgeKey());
  const nothing = async () => {};
  const service = {
    ...{ stop: nothing, restart: nothing, install: nothing },
    isConnected: async () => true,
  };
  process.exit(await join(address, secret, { store, service }));
}
/** Its pools, VMs and UPS only exist in memory. A test changes them through a file. */
const home = new TestMachine(inFolder("pretend"));
home.addPool("tank", {
  "tank/photos": {},
  "tank/vms": {},
  "tank/vms/dev": { type: "volume" },
});
const pool = home.pools.get("tank")!;
const datasets = new Map(home.datasets);
setInterval(() => {
  if (!existsSync(inFolder("pretend.json"))) return;
  const {
    ups = "",
    hasPool = true,
    isDenThere = true,
  } = JSON.parse(readFileSync(inFolder("pretend.json"), "utf8"));
  Object.assign(home, { ups, isDenThere });
  if (hasPool) {
    home.pools.set("tank", pool);
    home.datasets = new Map(datasets);
  } else {
    home.pools.clear();
    home.datasets.clear();
  }
}, 20);
const stopping = new AbortController();
process.once("SIGTERM", () => stopping.abort());
await runAgent(
  {
    store,
    jobs: new JobStore(folder),
    access: new Access(folder),
    ageKey: () => readAgeKey(folder),
    machine: {
      bootId: "aaaaaaaa-0000-4000-8000-000000000000",
      updater,
      restart: async () => {},
      replaceProgram: async () => {},
      leave: async () => {},
    },
    docker: options.docker ?? { containers: async () => [] },
    runner: { start: async () => {}, isRunning: async () => false },
    reporter: createReporter(updater),
    architecture: "x64",
    makeEngine: (machine) => (repo) =>
      createAppEngine({
        ...(gitAt && { run: runGit }),
        ...{ machine, repo: gitAt ? repo : { url: repoUrl }, root: folder },
        ...{ keyFile: keyFileIn(folder), leastFreeBytes: 0, ...options },
      }),
    makeBackups: (_, files, engine) =>
      fakeBackups({
        ...{ root: folder, store: inFolder("copies"), files, engine },
        isWaiting: () => existsSync(inFolder("backup-waits")),
      }),
    makeSettings: (readConfig) => {
      const settings = home.settings({
        ...{ readConfig, roundMs: 200, now: () => new Date() },
      });
      const held = async () => {
        while (existsSync(inFolder("machine-waits"))) await Bun.sleep(10);
      };
      return {
        ...settings,
        apply: async (seen, step) => {
          await held();
          return await settings.apply(seen, step);
        },
        controlVm: async (name, action, step) => {
          await held();
          await settings.controlVm(name, action, step);
        },
      };
    },
    ...{ run, folder, runtimeFolder: inFolder("run") },
    changed: (address) =>
      writeFileSync(inFolder("connected"), address === undefined ? "" : "yes"),
    timing: {
      connection: { firstWaitMs: 50, longestWaitMs: 100 },
      apps: { tellMs: 20 },
      ...{ usageMs: 200, disksMs: 50, holdMs: 100 },
      dns: {
        ...{
          everyMs: 100,
          patienceMs: 300,
          settleMs: 0,
          nameServers: () => [],
        },
        // Pi-hole that knows only what the agent has written for it.
        async resolve(_, name) {
          const file = inFolder("apps/pihole/hosts/snakeden.list");
          if (existsSync(inFolder("dns-is-silent"))) return undefined;
          if (!existsSync(file)) return [];
          return readFileSync(file, "utf8")
            .split("\n")
            .flatMap((line) => {
              const [address = "", one] = line.split(" ");
              return one === name ? [address] : [];
            });
        },
      },
    },
  },
  stopping.signal,
);
process.exit(0);
