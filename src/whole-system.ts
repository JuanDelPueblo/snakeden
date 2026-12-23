/** A real den, the real service of a machine, and a GitHub with a real Git repository, for tests. */
import type { Database } from "bun:sqlite";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DescribeImage } from "./core/drivers.ts";
import { MachineList } from "./core/machine-list.ts";
import { readSettings } from "./core/settings.ts";
import type { App, DenState, LogLine, Operation } from "./core/types.ts";
import { machineCare } from "./drivers/agent/index.ts";
import { FakeBootc, type FakeVersion } from "./agent/fake-bootc.ts";
import { FakeRegistry } from "./core/fake-registry.ts";
import { fakeGithub, token } from "./drivers/github/fake-github.ts";
import { githubDriver } from "./drivers/github/index.ts";
import type { Pace } from "./drivers/agent/pace.ts";
import { start } from "./start.ts";

export const machineId = "home-server";
const repo = "example/config";
const password = "a long password";

export type Files = Record<string, string>;

export async function wholeSystem(
  files: Files,
  {
    environment = {},
    describeImage = async (image) => ({ image, volumes: [], ports: [] }),
    patienceMs = 15_000,
    pace,
    isPushService,
    machinesToken,
  }: {
    environment?: Record<string, string>;
    describeImage?: DescribeImage;
    /** How long to wait for anything. Shorter than the limit of a test, so that it can say what is missing. */
    patienceMs?: number;
    /** How long the den waits for its machines. */
    pace?: Partial<Pace>;
    isPushService?: (endpoint: string) => boolean;
    /** With one, the machine reads Git over HTTP and has to sign in with it. */
    machinesToken?: string;
  } = {},
) {
  const folder = mkdtempSync(join(tmpdir(), "whole-"));
  let repoFolder = "";
  const github = await fakeGithub(repo, files, async (path) => {
    repoFolder = path;
  });
  const registry = new FakeRegistry();
  const registries = registry.serve();
  const behaviours = new Map<string, string>();
  const free = Bun.serve({ port: 0, fetch: () => new Response() });
  const { port } = free;
  await free.stop(true);
  const origin = `http://localhost:${port}`;
  let den: ReturnType<typeof start>;
  let cookie = "";
  let agent: Bun.Subprocess | undefined;

  async function startDen() {
    const settings = {
      ...readSettings({
        DEN_URL: origin,
        DEN_PASSWORD: password,
        DEN_SESSION_KEY: "k".repeat(32),
        DEN_DATA: join(folder, "den"),
        PORT: String(port),
      }),
      port: port!,
    };
    /** Like the real one, it starts with the secrets that the machine has given to its app. */
    const secrets = join(agentFolder, "secrets/snakeden/.env");
    const given = existsSync(secrets) ? readFileSync(secrets, "utf8") : "";
    const secret = (name: string) =>
      new RegExp(`^${name}=["']?([^"'\\n]+)`, "m").exec(given)?.[1];
    const ownToken = secret("GITHUB_TOKEN") ?? token;
    const readToken = secret("GITHUB_MACHINES_TOKEN") ?? machinesToken;
    const connect = (database: Database) => {
      const machines = new MachineList();
      const looking = machineCare(
        {
          ...{ database, dataFolder: join(folder, "den") },
          ...{ url: settings.url, machines, repo },
          agentFolder: join(folder, "programs"),
          access: {
            repo: {
              url: `https://github.com/${repo}.git`,
              ...(readToken && { token: readToken }),
            },
          },
        },
        {
          pace: {
            ...{ lookMs: 20, askMs: 300, reportEveryMs: 1, staleMs: 300 },
            // Everything here happens much more often.
            mostMessages: 2000,
            ...pace,
          },
        },
      );
      return {
        machines,
        ...looking,
        drivers: [
          githubDriver(
            {
              ...{ repo, token: ownToken },
              ...{ database, api: github.api, git: github.git },
              machinesToken: readToken,
              onNewMachinesToken: (token) => looking.care.renewRepoToken(token),
            },
            ...([5, 500] as const),
          ),
        ],
        describeImage,
      };
    };
    const updates = { lookMs: 50 };
    den = start(settings, connect, {}, { updates, isPushService });
    const login = await post("/api/login", { password });
    cookie = login.headers.get("set-cookie")!.split(";")[0]!;
  }

  const post = (path: string, body: unknown) =>
    inTime(
      fetch(origin + path, {
        method: "POST",
        headers: { origin, cookie },
        body: JSON.stringify(body),
      }),
      `the answer to ${path}`,
    );

  let seen: { state: DenState; at: number } | undefined;
  /** What a browser sees after it has opened the page. */
  async function read(): Promise<DenState> {
    const state = await inTime(readNow(), "the state of the den");
    seen = { state, at: Date.now() };
    return state;
  }
  async function readNow(): Promise<DenState> {
    const response = await fetch(`${origin}/api/events`, {
      headers: { cookie },
    });
    let text = "";
    const decoder = new TextDecoder();
    for await (const part of response.body!) {
      text += decoder.decode(part, { stream: true });
      const data = /^data: (.*)$/m.exec(text.split("\n\n")[0]!)?.[1];
      // Leaving the loop closes the stream.
      if (text.includes("\n\n") && data) return JSON.parse(data) as DenState;
    }
    throw new Error("The den said nothing.");
  }

  async function until<T>(
    look: (state: DenState) => T | undefined | false,
    what: string,
    ms = patienceMs,
  ): Promise<T> {
    const end = Date.now() + ms;
    for (;;) {
      const found = look(await read());
      if (found) return found;
      if (agent && agent.exitCode !== null) {
        throw notInTime(`${what}, because the agent has ended`);
      }
      if (Date.now() > end) throw notInTime(what);
      await Bun.sleep(25);
    }
  }

  async function inTime<T>(work: Promise<T>, what: string): Promise<T> {
    const late = Promise.withResolvers<never>();
    const timer = setTimeout(() => late.reject(notInTime(what)), patienceMs);
    try {
      return await Promise.race([work, late.promise]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** With all that shows who waits for whom. */
  function notInTime(what: string): Error {
    const { apps, operations, machines, configSources } = seen?.state ?? {};
    const den = { apps, operations, machines, configSources };
    const age = seen ? `${Date.now() - seen.at} ms ago` : "never";
    const holds = ["wait", "job-waits"].filter((name) =>
      existsSync(join(agentFolder, name)),
    );
    return new Error(
      [
        `Not in time: ${what}.`,
        `The den, seen ${age}: ${JSON.stringify(den, null, 1)}`,
        `The agent, exit code ${agent?.exitCode}, held by ${JSON.stringify(holds)}:`,
        ...["jobs", "state"].flatMap((name) =>
          textsIn(join(agentFolder, name)),
        ),
        `Its programs:\n${agent ? programsOf(agent.pid) : ""}`,
        `Its log:\n${agentLog()}`,
      ].join("\n"),
    );
  }

  const agentFolder = join(folder, "machine");
  const logFile = join(folder, "agent.log");
  const agentLog = () =>
    existsSync(logFile) ? readFileSync(logFile, "utf8") : "";
  function run(...command: string[]) {
    const log = Bun.file(logFile).writer({ highWaterMark: 1 });
    const child = Bun.spawn(
      [
        ...[process.execPath, join(import.meta.dir, "agent/test-service.ts")],
        ...[agentFolder, repoFolder, ...command],
      ],
      {
        stdout: "pipe",
        stderr: "pipe",
        env: {
          ...{ ...process.env, REGISTRY_AT: registries.url },
          ...(machinesToken && { GIT_AT: github.git }),
          ...environment,
        },
      },
    );
    for (const stream of [child.stdout, child.stderr]) {
      void (async () => {
        const before = agentLog();
        if (before) log.write(before);
        for await (const part of stream) {
          log.write(part);
          await log.flush();
        }
      })();
    }
    return child;
  }

  async function logs(app: string): Promise<LogLine[]> {
    const query = new URLSearchParams({ id: app, lines: "50" });
    const response = await fetch(`${origin}/api/apps/logs?${query}`, {
      headers: { cookie },
    });
    let text = "";
    for await (const part of response.body!) {
      text += new TextDecoder().decode(part);
      const data = /event: lines\ndata: (.*)\n\n/.exec(text)?.[1];
      if (data) return JSON.parse(data) as LogLine[];
    }
    throw new Error(`No logs: ${text}`);
  }

  const system = {
    origin,
    github,
    registry,
    /** Puts a new version into its registry. "crashes", for example, is what `FakeDocker` then does with it. */
    publish(image: string, behaviour?: "crashes" | "sick"): string {
      if (behaviour) {
        behaviours.set(image, `-${behaviour}`);
        const file = join(agentFolder, "behaviours.json");
        writeFileSync(file, JSON.stringify([...behaviours]));
      }
      // As most projects do it, so that people know which one to use.
      return registry.publish(image, { also: ["latest"] });
    },
    folder,
    agentFolder,
    /** Where the config repo is, for another machine. */
    repoFolder: () => repoFolder,
    agentLog,
    post,
    read,
    until,
    startDen,
    stopDen: () => den.stop(),
    startAgent() {
      agent = run();
    },
    /** Resolves when it has ended by itself, as with a restart of the machine. */
    agentEnded: async () => void (await agent?.exited),
    /** Which versions of the system there are, oldest first. The machine runs the first one. */
    publishSystems(versions: FakeVersion[], isFirst = false) {
      const file = join(agentFolder, "system.json");
      if (isFirst) FakeBootc.write(file, versions);
      else {
        const state = JSON.parse(readFileSync(file, "utf8"));
        writeFileSync(file, JSON.stringify({ ...state, versions }));
      }
    },
    /** As the power or the memory of the machine does it. */
    async killAgent() {
      agent?.kill("SIGKILL");
      await agent?.exited;
    },
    /** The same for all of it. It starts again with `startAgent`. */
    async cutPower() {
      await system.killAgent();
      const file = join(agentFolder, "system.json");
      const state = JSON.parse(readFileSync(file, "utf8"));
      const starts = state.starts + 1;
      writeFileSync(file, JSON.stringify({ ...state, starts }));
    },
    /** Lets no container start until the answer is called. */
    holdDocker: () => system.hold("wait"),
    /** The same for backups, which copy everything in a moment otherwise. */
    holdBackups: () => system.hold("backup-waits"),
    get<T>(path: string): Promise<T> {
      return fetch(origin + path, { headers: { cookie } }).then(
        (response) => response.json() as Promise<T>,
      );
    },
    /** A line that stays open, as a page has one. `from` is the address of that page. */
    connect: (path: string, from = origin) =>
      new WebSocket(origin.replace("http", "ws") + path, {
        headers: { cookie, origin: from },
      } as unknown as string[]),
    /** The same for changes of the machine itself and its VMs. */
    holdMachine: () => system.hold("machine-waits"),
    /** The same for automations. */
    holdJobs: () => system.hold("job-waits"),
    hold(name: string) {
      const file = join(agentFolder, name);
      writeFileSync(file, "");
      return () => rmSync(file, { force: true });
    },
    /** Until then, the machine may not have heard of a change that somebody has begun. */
    async untilJobRuns(): Promise<void> {
      const end = Date.now() + patienceMs;
      const isRunning = () =>
        textsIn(join(agentFolder, "jobs")).some((text) =>
          /"status": ?"running"/.test(text),
        );
      while (!isRunning()) {
        if (Date.now() > end) throw notInTime("the start of the change");
        await Bun.sleep(5);
      }
    },
    /** Changes the pretend pool, network and UPS of the machine. */
    pretend(state: { ups?: string; hasPool?: boolean; isDenThere?: boolean }) {
      writeFileSync(join(agentFolder, "pretend.json"), JSON.stringify(state));
    },
    async join() {
      const invited = await post("/api/machines/invite", {
        name: "Home server",
      });
      const { command } = (await invited.json()) as { command: string };
      const child = run("join", ...command.split(" ").slice(-2));
      const code = await inTime(child.exited, "the end of joining");
      if (code !== 0) throw new Error(agentLog());
    },
    app: (name: string) => (state: DenState) =>
      state.apps.find(({ id }) => id === `${machineId}/${name}`),
    /** Asks the machine what Git has, and agrees to it as a browser does. */
    async applyAll(): Promise<Record<string, unknown>> {
      const id = `agent:${machineId}`;
      await post("/api/config/check", { id });
      const source = await until(
        ({ configSources: [one] }) => one && one.changes.length > 0 && one,
        "changes in Git",
      );
      const seen = source.changes.map(({ id, kind }) => ({ id, kind }));
      return { id, commit: source.commit!.id, seen };
    },
    /** What to send to accept a version, once nothing speaks against it. */
    async update(app: string, version: string) {
      const found = await until((state) => {
        const one = system.app(app)(state);
        const next = one?.updates?.find(
          ({ changes, problem }) =>
            !problem && changes.some(({ to }) => to === version),
        );
        return next && { one: one!, next };
      }, `version ${version}`);
      const { id, commit } = found.next;
      return {
        ...{ id: found.one.id, action: "update", update: { id, commit } },
        otherChanges: found.one.otherChanges?.id,
      };
    },
    /** Sends a request to the den, and waits for the end of the change that it starts. */
    async change(path: string, body: unknown): Promise<Operation> {
      return await system.endOf(await system.begin(path, body));
    },
    async begin(path: string, body: unknown): Promise<string> {
      const response = await post(path, body);
      const answer = (await response.json()) as Operation & {
        problem?: string;
      };
      if (!response.ok) throw new Error(answer.problem);
      return answer.id;
    },
    endOf: (id: string) =>
      until(
        ({ operations }) =>
          operations.find((one) => one.id === id && one.status !== "running"),
        "the end of the change",
      ),
    logs: (app: string) => inTime(logs(app), `the logs of ${app}`),
    async stop() {
      agent?.kill("SIGKILL");
      await den.stop();
      await github.stop();
      await registries.stop();
      rmSync(folder, { recursive: true, force: true });
    },
  };
  await startDen();
  return system;
}

function textsIn(folder: string): string[] {
  if (!existsSync(folder)) return [];
  return readdirSync(folder, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .flatMap(({ name }) => {
      const file = join(folder, name);
      try {
        return `${file}: ${readFileSync(file, "utf8")}`;
      } catch (error) {
        // The agent writes a new file next to the old one and then renames it.
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw error;
      }
    });
}

/** Each one with its age, its state and what it waits for in Linux. */
function programsOf(pid: number): string {
  const columns = "pid=,ppid=,etimes=,stat=,wchan:20=,args=";
  const { stdout } = Bun.spawnSync(["ps", "-e", "-o", columns]);
  const all = stdout.toString().split("\n");
  const own = new Set([String(pid)]);
  // A program can have a smaller number than the one that has started it.
  for (let before = 0; before !== own.size;) {
    before = own.size;
    for (const line of all) {
      const [id = "", parent = ""] = line.trim().split(/ +/);
      if (own.has(parent)) own.add(id);
    }
  }
  return all.filter((line) => own.has(line.trim().split(/ +/)[0]!)).join("\n");
}

export type WholeSystem = Awaited<ReturnType<typeof wholeSystem>>;
export const versionOf = (app: App | undefined) =>
  app?.services[0]?.image.split(":")[1];
