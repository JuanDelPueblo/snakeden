/**
 * The real service in a process of its own, with a folder in place of the machine and a Docker that only
 * exists in a file. Tests start and kill it: bun src/agent/test-service.ts <folder> <repo> [join …]
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join as joinPath } from "node:path";
import { registriesAt } from "../core/fake-registry.ts";
import { Access } from "./access.ts";
import { runAgent } from "./agent-process.ts";
import { keyFileIn, newAgeKey, readAgeKey, saveAgeKey } from "./age-key.ts";
import { bootcUpdater } from "./bootc.ts";
import { ChangedFiles } from "./changed-files.ts";
import { FakeBootc } from "./fake-bootc.ts";
import { LastLook } from "./last-look.ts";
import { createBackups } from "./backups/backups.ts";
import { fakeBackups } from "./backups/fake-backups.ts";
import { CopiedFolders } from "./backups/test-lab.ts";
import { createAppEngine, type EngineOptions } from "./apps/engine.ts";
import { FakeDocker } from "./docker/fake-docker.ts";
import type { Project } from "./docker/types.ts";
import { join } from "./join.ts";
import { TestMachine } from "./machine/test-machine.ts";
import { createReporter } from "./report.ts";
import { type Machine, runJob } from "./requests.ts";
import { type Run, run } from "./run.ts";
import { JobStore, Store } from "./store.ts";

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
    const file = inFolder("behaviours.json");
    if (existsSync(file)) {
      this.behaviours = new Map(JSON.parse(readFileSync(file, "utf8")));
    }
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

  override async exec(
    ...options: Parameters<FakeDocker["exec"]>
  ): Promise<number | undefined> {
    while (existsSync(inFolder("job-waits"))) await Bun.sleep(10);
    return await super.exec(...options);
  }

  override async down(project: string): Promise<void> {
    while (existsSync(inFolder("down-waits"))) await Bun.sleep(10);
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
/** The same for the projects whose images are built here. Each one is a folder. */
const projectsAt = process.env.PROJECTS_AT;
const isMoved = gitAt !== undefined || projectsAt !== undefined;
const runGit: Run = (command, options = {}) => {
  const move = (text: string) =>
    text
      .replaceAll("https://github.com", gitAt ?? "https://github.com")
      .replaceAll("https://git.example.com", projectsAt ?? "/nowhere");
  const environment = Object.entries({
    ...options.environment,
    GIT_ALLOW_PROTOCOL: "http:file",
  }).map(([name, value]) => [name, move(value)]);
  return run(command[0] === "git" ? command.map(move) : command, {
    ...options,
    environment: Object.fromEntries(environment),
  });
};

/** Where all registries are. Without it, none of them answers. */
const registryAt = process.env.REGISTRY_AT;
const registries: EngineOptions["registries"] = {
  registry: registryAt
    ? registriesAt(registryAt)
    : { lookup: async () => [], fetch: () => Promise.reject(new Error()) },
  everyMs: 0,
};

const store = new TestStore(folder);
/** Its system is an image, once a test has said which versions there are. */
const systemFile = inFolder("system.json");
if (!existsSync(systemFile)) {
  // An old one would be an alert.
  const today = new Date().toISOString().slice(0, 10).replaceAll("-", "");
  FakeBootc.write(systemFile, [{ version: today }]);
}
const system = new FakeBootc(systemFile);
/** Since when it runs, which counts when nothing says since when it needs a restart. */
mkdirSync(inFolder("proc/1"), { recursive: true });
const updater = bootcUpdater({
  ...{ run: system.run, look: new LastLook(folder), root: folder },
  freeBytes: async () => 1e12,
});
const startedAt = Date.now();
const lasting =
  process.env.REAL_DOCKER === undefined ? new LastingDocker() : undefined;
const options: Partial<EngineOptions> = lasting
  ? {
      docker: lasting,
      // The disk of the computer that runs the tests may be busy with something else for a minute.
      run: async (command, options) =>
        command[0] === "sync"
          ? { code: 0, out: "", error: "" }
          : await (isMoved ? runGit : run)(command, options),
      firewall: { allow: async () => {} },
      // Nothing listens there.
      traefik: { host: "127.0.0.1", port: 9 },
      timing: { limitMs: 50, crashingMs: -1, everyMs: 5, steadyMs: 0 },
    }
  : {
      socket: process.env.REAL_DOCKER,
      firewall: { allow: async () => {} },
      timing: {
        crashingMs: 3000,
        ...(process.env.LIMIT_MS && {
          limitMs: Number(process.env.LIMIT_MS),
        }),
      },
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
const home = new TestMachine(process.env.PRETEND_AT ?? inFolder("pretend"));
home.addPool("tank", {
  "tank/photos": {},
  "tank/vms": {},
  "tank/vms/dev": { type: "volume" },
});
if (process.env.FAKE_VM_RECOVERY === "1") home.addPool("vault");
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
const jobs = new JobStore(folder);
/** At first the machine is the one that the den runs on. A restart makes another one of it. */
const bootIdPath = "/proc/sys/kernel/random/boot_id";
const { starts } = system.state;
const bootId =
  starts === 1
    ? // Several machines can be on one computer in a test.
      (process.env.BOOT_ID ?? readFileSync(bootIdPath, "utf8").trim())
    : `aaaaaaaa-0000-4000-8000-${String(starts).padStart(12, "0")}`;
const jobsHere = new Set<string>();
/** What a job of the system needs. */
const jobMachine = { updater } as Machine;
const stopping = new AbortController();
process.once("SIGTERM", () => stopping.abort());
await runAgent(
  {
    store,
    jobs,
    access: new Access(folder),
    ageKey: () => readAgeKey(folder),
    machine: {
      bootId,
      updater,
      // The test starts it again.
      async restart() {
        system.restart();
        // As systemd does it before the machine goes off.
        stopping.abort();
      },
      replaceProgram: async () => {},
      leave: async () => {},
    },
    docker: lasting ?? {
      containers: async () => [],
      listRunning: async () => [],
      pidOf: async () => undefined,
    },
    runner: {
      // The real one starts a process of its own.
      async start(id) {
        jobsHere.add(id);
        void runJob(id, { jobs, machine: jobMachine, farewellMs: 0 }).finally(
          () => jobsHere.delete(id),
        );
      },
      isRunning: async (id) => jobsHere.has(id),
    },
    reporter: createReporter(updater, {
      readText: async (path) =>
        path === bootIdPath ? bootId : readFileSync(path, "utf8"),
    }),
    makeChangedFiles: (options) =>
      new ChangedFiles({ ...options, root: folder }),
    architecture: "x64",
    makeEngine: (machine) => (repo) =>
      createAppEngine({
        ...(isMoved && { run: runGit }),
        ...{ machine, repo: gitAt ? repo : { url: repoUrl }, root: folder },
        ...{ keyFile: keyFileIn(folder), leastFreeBytes: 0, registries },
        ...options,
        ...(process.env.REAL_SPACE === undefined && {
          readSpace: async () => ({
            usedBytes: existsSync(inFolder("disk-is-full")) ? 99e9 : 10e9,
            totalBytes: 100e9,
          }),
        }),
      }),
    makeBackups: (machine, files, engine) =>
      process.env.REAL_BACKUPS === undefined
        ? fakeBackups({
            ...{ root: folder, store: inFolder("copies"), files, engine },
            machine: home,
            isWaiting: () => existsSync(inFolder("backup-waits")),
          })
        : createBackups({
            ...{ machine, files, engine, root: folder },
            ...{ keyFile: keyFileIn(folder), machineFiles: ["state.json"] },
            // Not every computer has ZFS.
            ...(process.env.REAL_BACKUPS === "copies" && {
              ...{ folders: new CopiedFolders(), isMounted: () => true },
            }),
          }),
    makeSettings: (readConfig) => {
      const settings = home.settings({
        ...{ readConfig, roundMs: 200, now: () => new Date() },
        // The real one is a whole system from the internet.
        async getImage({ name }, _, step) {
          step(`Downloading ${name}`);
          writeFileSync(inFolder("image.qcow2"), name);
          return inFolder("image.qcow2");
        },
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
    incusSocket: home.paths.incus,
    now: () =>
      Date.now() +
      (existsSync(inFolder("clock"))
        ? Number(readFileSync(inFolder("clock"), "utf8"))
        : 0),
    changed: (address) =>
      writeFileSync(inFolder("connected"), address === undefined ? "" : "yes"),
    timing: {
      connection: { firstWaitMs: 50, longestWaitMs: 100, refusedMs: 300 },
      apps: {
        ...{ tellMs: 20, scheduleMs: 200 },
        ...(projectsAt && { watchMs: 200 }),
        ...(registryAt && { newerMs: 300 }),
      },
      // A minute takes less than a second.
      clock: () => startedAt + (Date.now() - startedAt) * 100,
      usage: {
        firstLookMs: 20,
        ...(lasting && { readText: (path) => lasting.readText(path) }),
      },
      ...{ usageMs: 200, disksMs: 50, holdMs: 100, spaceMs: 100 },
      comeback: { everyMs: 50, patienceMs: 5_000 },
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
