/** A real den, the real service of a machine, and a GitHub with a real Git repository, for tests. */
import type { Database } from "bun:sqlite";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MachineList } from "./core/machine-list.ts";
import { readSettings } from "./core/settings.ts";
import type { App, DenState, LogLine, Operation } from "./core/types.ts";
import { machineCare } from "./drivers/agent/index.ts";
import { FakeBootc, type FakeVersion } from "./agent/fake-bootc.ts";
import { fakeGithub, token } from "./drivers/github/fake-github.ts";
import { githubDriver } from "./drivers/github/index.ts";
import { start } from "./start.ts";

export const machineId = "home-server";
const repo = "example/config";
const password = "a long password";

export type Files = Record<string, string>;

export async function wholeSystem(
  files: Files,
  { environment = {} }: { environment?: Record<string, string> } = {},
) {
  const folder = mkdtempSync(join(tmpdir(), "whole-"));
  let repoFolder = "";
  const github = await fakeGithub(repo, files, async (path) => {
    repoFolder = path;
  });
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
    const connect = (database: Database) => {
      const machines = new MachineList();
      return {
        machines,
        ...machineCare(
          {
            ...{ database, dataFolder: join(folder, "den") },
            ...{ url: settings.url, machines, repo },
            agentFolder: join(folder, "programs"),
            access: { repo: { url: `https://github.com/${repo}.git` } },
          },
          { pace: { lookMs: 20, askMs: 300, reportEveryMs: 1, staleMs: 300 } },
        ),
        drivers: [
          githubDriver(
            {
              ...{ repo, token, bot: "renovate[bot]" },
              ...{ database, api: github.api },
            },
            ...([5, 500] as const),
          ),
        ],
      };
    };
    den = start(settings, connect, {}, { updates: { lookMs: 50 } });
    const login = await post("/api/login", { password });
    cookie = login.headers.get("set-cookie")!.split(";")[0]!;
  }

  const post = (path: string, body: unknown) =>
    fetch(origin + path, {
      method: "POST",
      headers: { origin, cookie },
      body: JSON.stringify(body),
    });

  /** What a browser sees after it has opened the page. */
  async function read(): Promise<DenState> {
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
    ms = 10_000,
  ): Promise<T> {
    const end = Date.now() + ms;
    for (;;) {
      const state = await read();
      const found = look(state);
      if (found) return found;
      if (Date.now() > end) {
        const { apps, operations, machines, configSources } = state;
        const seen = { apps, operations, machines, configSources };
        throw new Error(
          `Not in time: ${what}. ${JSON.stringify(seen, null, 1)}\n${agentLog()}`,
        );
      }
      await Bun.sleep(25);
    }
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
        env: { ...process.env, ...environment },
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

  const system = {
    github,
    folder,
    agentFolder,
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
    /** Lets no container start until the answer is called. */
    holdDocker: () => system.hold("wait"),
    /** The same for backups, which copy everything in a moment otherwise. */
    holdBackups: () => system.hold("backup-waits"),
    get<T>(path: string): Promise<T> {
      return fetch(origin + path, { headers: { cookie } }).then(
        (response) => response.json() as Promise<T>,
      );
    },
    /** The same for changes of the machine itself and its VMs. */
    holdMachine: () => system.hold("machine-waits"),
    /** The same for automations. */
    holdJobs: () => system.hold("job-waits"),
    hold(name: string) {
      const file = join(agentFolder, name);
      writeFileSync(file, "");
      return () => rmSync(file, { force: true });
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
      if ((await child.exited) !== 0) throw new Error(agentLog());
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
      }, `the proposal of ${version}`);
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
        60_000,
      ),
    async logs(app: string): Promise<LogLine[]> {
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
    },
    async stop() {
      agent?.kill("SIGKILL");
      await den.stop();
      await github.stop();
      rmSync(folder, { recursive: true, force: true });
    },
  };
  await startDen();
  return system;
}

export type WholeSystem = Awaited<ReturnType<typeof wholeSystem>>;
export const versionOf = (app: App | undefined) =>
  app?.services[0]?.image.split(":")[1];
