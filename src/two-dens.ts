/** A main den, a den at home and several machines, with a line between home and the rest that tests cut. */
import type { Database } from "bun:sqlite";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DescribeImage } from "./core/drivers.ts";
import { readHomeKey, tokenOf } from "./core/home-key.ts";
import { MachineList } from "./core/machine-list.ts";
import { readSettings } from "./core/settings.ts";
import type { DenState, Operation } from "./core/types.ts";
import { machineCare } from "./drivers/agent/index.ts";
import { fakeGithub, token } from "./drivers/github/fake-github.ts";
import { githubDriver } from "./drivers/github/index.ts";
import { homeApp, homeSecret } from "./features/home-den/files.ts";
import { fakePushService } from "./features/notifications/fake-push-service.ts";
import { start } from "./start.ts";

const repo = "example/config";
const patienceMs = 20_000;
const pace = {
  ...{ lookMs: 20, askMs: 100, reportEveryMs: 1 },
  ...{ graceMs: 300, firstMs: 3000 },
};
/** Each is a computer of its own. */
const bootIds = {
  vps: "aaaaaaaa-0000-4000-8000-000000000001",
  home: "aaaaaaaa-0000-4000-8000-000000000002",
  garage: "aaaaaaaa-0000-4000-8000-000000000003",
};
export type MachineName = keyof typeof bootIds;
export const machines = Object.keys(bootIds) as MachineName[];

/** A way to a port that can be closed. Whatever goes through it then breaks off. */
async function gateTo(target: number) {
  const open = new Set<Socket>();
  let isOpen = true;
  const server = createServer((from) => {
    if (!isOpen) return void from.destroy();
    const to = connect(target, "127.0.0.1");
    for (const one of [from, to]) {
      open.add(one);
      one.on("error", () => {});
      one.on("close", () => {
        open.delete(one);
        from.destroy();
        to.destroy();
      });
    }
    from.pipe(to).pipe(from);
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  return {
    port: (server.address() as { port: number }).port,
    close() {
      isOpen = false;
      for (const one of open) one.destroy();
    },
    open: () => void (isOpen = true),
    end: () => {
      for (const one of open) one.destroy();
      server.close();
    },
  };
}

async function freePort(): Promise<number> {
  const free = Bun.serve({ port: 0, fetch: () => new Response() });
  const { port } = free;
  await free.stop(true);
  return port!;
}

const describeImage: DescribeImage = async (image) => ({
  ...{ image, volumes: [], ports: [] },
});

const homeKeyIn = (secrets: string) =>
  new RegExp(`${homeSecret}=['"]?([\\w.-]+)`).exec(secrets)?.[1];

export type TwoDens = Awaited<ReturnType<typeof twoDens>>;

export async function twoDens(files: Record<string, string>) {
  const folder = mkdtempSync(join(tmpdir(), "two-dens-"));
  let repoFolder = "";
  const github = await fakeGithub(repo, files, async (path) => {
    repoFolder = path;
  });
  const pushes = fakePushService();
  const [mainPort, homePort] = [await freePort(), await freePort()];
  /** Everybody at home gets to the main den through this one. */
  const line = await gateTo(mainPort);
  const mainUrl = `http://localhost:${line.port}`;
  const homeUrl = `http://localhost:${homePort}`;
  let isOutsideThere = true;
  let login = {
    password: "a long password",
    sessionKey: "k".repeat(32),
  };
  const agents = new Map<MachineName, Bun.Subprocess>();
  const folderOf = (name: MachineName) => join(folder, name);
  const logOf = (name: MachineName) => join(folder, `${name}.log`);

  const forTests = {
    updates: { lookMs: 50 },
    isPushService: pushes.isPushService,
    home: {
      url: homeUrl,
      main: { lookMs: 30, silentMs: 1500 },
      home: {
        ...{ aliveMs: 200, firstWaitMs: 50, longestWaitMs: 200 },
        ...{ outageMs: 700, steadyMs: 200, lookMs: 50 },
      },
      setUp: { askMs: 100, answerMs: 4000 },
      keepUp: { lookMs: 100, provenMs: 0 },
      isOutsideThere: async () => isOutsideThere,
    },
  };

  type Running = ReturnType<typeof start>;
  let main: Running | undefined;
  let home: Running | undefined;

  function startMain() {
    const settings = {
      ...readSettings({
        ...{ DEN_URL: mainUrl, DEN_PASSWORD: login.password },
        ...{ DEN_SESSION_KEY: login.sessionKey, PORT: String(mainPort) },
        DEN_DATA: join(folder, "main-den"),
      }),
    };
    main = start(
      settings,
      (database: Database) => {
        const machines = new MachineList();
        return {
          ...{ machines, repo },
          ...machineCare(
            {
              ...{ database, dataFolder: settings.dataFolder, machines, repo },
              ...{ url: settings.url, agentFolder: join(folder, "programs") },
              access: { repo: { url: `https://github.com/${repo}.git` } },
            },
            { pace, ownBootId: bootIds.vps },
          ),
          describeImage,
          drivers: [
            githubDriver(
              {
                ...{ repo, token, bot: "renovate[bot]", database },
                api: github.api,
              },
              ...([5, 300] as const),
            ),
          ],
        };
      },
      {},
      forTests,
    );
  }

  /** The key in the environment of the container, and the one that the den in it has started with. */
  const homeKeyNow = (): string | undefined => {
    const file = join(folderOf("home"), "secrets", homeApp, ".env");
    return existsSync(file) ? homeKeyIn(readFileSync(file, "utf8")) : undefined;
  };
  let runsWith: string | undefined;
  /** As its container would, with what the machine has put into its environment. */
  function startHome() {
    const key = (runsWith = homeKeyNow()!);
    const settings = readSettings({
      ...{ DEN_URL: homeUrl, MAIN_DEN_URL: mainUrl, HOME_DEN_KEY: key },
      ...{ PORT: String(homePort), DEN_DATA: join(folder, "home-den") },
    });
    home = start(
      settings,
      (database, _, homeRepo) => {
        const machines = new MachineList();
        return {
          machines,
          describeImage,
          drivers: [],
          ...machineCare(
            {
              ...{ database, dataFolder: settings.dataFolder, machines },
              ...{ url: settings.url, agentFolder: join(folder, "programs") },
              ...{ repo: homeRepo, homeKey: settings.home!.key },
            },
            { pace, ownBootId: bootIds.home },
          ),
        };
      },
      {},
      forTests,
    );
  }
  /** Docker on the machine at home only pretends, so this starts the den that it should run. */
  let isOver = false;
  let isHomeWanted = true;
  const looking = (async () => {
    while (!isOver) {
      await Bun.sleep(30);
      // Docker makes another container for another key, too fast to be seen here.
      const isUp =
        isHomeWanted &&
        imageOf("home", homeApp) !== undefined &&
        (!home || homeKeyNow() === runsWith);
      if (isUp && !home) startHome();
      if (!isUp && home) {
        const last = home;
        home = undefined;
        await last.stop();
      }
    }
  })();

  /** What Docker runs on a machine. */
  function imageOf(machine: MachineName, app: string): string | undefined {
    const file = join(folderOf(machine), "docker.json");
    if (!existsSync(file)) return undefined;
    try {
      const { running } = JSON.parse(readFileSync(file, "utf8")) as {
        running: [string, { image: string }[]][];
      };
      return new Map(running).get(app)?.[0]?.image;
    } catch {
      // It's just being written.
      return undefined;
    }
  }

  function runAgent(name: MachineName, ...command: string[]) {
    const child = Bun.spawn(
      [
        ...[process.execPath, join(import.meta.dir, "agent/test-service.ts")],
        ...[folderOf(name), repoFolder, ...command],
      ],
      {
        stdout: Bun.file(`${logOf(name)}${command[0] ?? ""}`),
        stderr: Bun.file(`${logOf(name)}.error`),
        env: {
          ...process.env,
          BOOT_ID: bootIds[name],
          // Only home is behind the line that can be cut.
          ...(name === "vps" &&
            !command[0] && { DEN_AT: `http://localhost:${mainPort}` }),
        },
      },
    );
    return child;
  }

  /** One of the two dens, as a browser sees it. Browsers aren't behind the line of the home. */
  function browser(which: "main" | "home") {
    const at = `http://localhost:${which === "main" ? mainPort : homePort}`;
    const origin = which === "main" ? mainUrl : homeUrl;
    let cookie = "";
    let last: DenState | undefined;
    const post = (path: string, body: unknown = {}) =>
      fetch(at + path, {
        method: "POST",
        headers: { origin, cookie },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(patienceMs),
      });
    async function read(): Promise<DenState | undefined> {
      const response = await fetch(`${at}/api/events`, {
        headers: { cookie },
        signal: AbortSignal.timeout(patienceMs),
      }).catch(() => undefined);
      if (!response?.ok) return undefined;
      let text = "";
      const decoder = new TextDecoder();
      for await (const part of response.body!) {
        text += decoder.decode(part, { stream: true });
        const data = /^data: (.*)$/m.exec(text.split("\n\n")[0]!)?.[1];
        if (text.includes("\n\n") && data) {
          return (last = JSON.parse(data) as DenState);
        }
      }
      return undefined;
    }
    /** Opens a stream as a page does. The answer is over when the den ends it. */
    async function watch(): Promise<{ isOver: () => boolean }> {
      const response = await fetch(`${at}/api/events`, { headers: { cookie } });
      let isOver = false;
      void (async () => {
        for await (const _ of response.body!);
      })()
        .catch(() => {})
        .finally(() => (isOver = true));
      return { isOver: () => isOver };
    }
    async function until<T>(
      look: (state: DenState) => T | undefined | false,
      what: string,
      ms = patienceMs,
    ): Promise<T> {
      const end = Date.now() + ms;
      for (;;) {
        const state = await read();
        const found = state && look(state);
        if (found) return found;
        if (Date.now() > end) throw notInTime(`${what} in the ${which} den`);
        await Bun.sleep(30);
      }
    }
    function notInTime(what: string): Error {
      const { apps, operations, dens, configSources, connections } = last ?? {};
      const logs = machines.map((name) => {
        const lines = [logOf(name), `${logOf(name)}.error`].flatMap((file) =>
          existsSync(file) ? readFileSync(file, "utf8").split("\n") : [],
        );
        // It tries again many times in a second.
        return [`${name}:`, ...new Set(lines)].join("\n");
      });
      const seen = { dens, connections, operations, configSources, apps };
      return new Error(
        `Not in time: ${what}. ${JSON.stringify(seen, null, 1)}\n${logs.join("\n")}`,
      );
    }
    const self = {
      ...{ at, origin, post, read, until, watch },
      cookie: () => cookie,
      useCookie: (other: string) => void (cookie = other),
      async logIn(password = login.password): Promise<number> {
        const answer = await post("/api/login", { password });
        if (answer.ok) {
          cookie = answer.headers
            .getSetCookie()
            .map((one) => one.split(";")[0]!)
            .filter((one) => !one.endsWith("="))
            .join("; ");
        }
        return answer.status;
      },
      async begin(path: string, body: unknown = {}): Promise<string> {
        const answer = await post(path, body);
        const reply = (await answer.json()) as Operation & { problem?: string };
        if (!answer.ok) throw new Error(reply.problem);
        return reply.id;
      },
      endOf: (id: string) =>
        until(
          ({ operations }) =>
            operations.find((one) => one.id === id && one.status !== "running"),
          "the end of the change",
        ),
      change: async (path: string, body: unknown = {}) =>
        await self.endOf(await self.begin(path, body)),
      app: (id: string) =>
        until(({ apps }) => apps.find((one) => one.id === id), id),
      async installAll(name: MachineName): Promise<void> {
        const id = `agent:${name}`;
        await post("/api/config/check", { id });
        const source = await until(
          ({ configSources }) =>
            configSources.find((one) => one.id === id && one.changes.length),
          `changes for ${name}`,
        );
        const seen = source.changes.map(({ id, kind }) => ({ id, kind }));
        const commit = source.commit!.id;
        const done = await self.change("/api/config/apply", {
          ...{ id, commit, seen },
        });
        // The page was a moment old, as it can be for anybody.
        if (done.problem?.startsWith("Git has newer changes")) {
          return await self.installAll(name);
        }
        if (done.status !== "succeeded") throw new Error(done.problem);
      },
    };
    return self;
  }

  const world = {
    ...{ folder, github, pushes, line, mainUrl, homeUrl, imageOf, folderOf },
    main: browser("main"),
    home: browser("home"),
    browser,
    startMain,
    async stopMain() {
      await main?.stop();
      main = undefined;
    },
    setLogin: (next: Partial<typeof login>) => {
      login = { ...login, ...next };
    },
    /** What a stolen home den would show the main one, as it stands in its container. */
    homeToken: (): string => tokenOf(readHomeKey(homeKeyNow()!)!),
    /** Whether a machine would obey a home den. */
    trustsHome: (name: MachineName): boolean =>
      JSON.parse(readFileSync(join(folderOf(name), "state.json"), "utf8"))
        .home !== undefined,
    setOutside: (isThere: boolean) => void (isOutsideThere = isThere),
    /** Stops the home den, and starts it again when the answer is called. */
    async pauseHome() {
      isHomeWanted = false;
      while (home) await Bun.sleep(10);
      return () => void (isHomeWanted = true);
    },
    async join(name: MachineName) {
      const invited = await world.main.post("/api/machines/invite", { name });
      const { command } = (await invited.json()) as { command: string };
      const child = runAgent(name, "join", ...command.split(" ").slice(-2));
      if ((await child.exited) !== 0) {
        throw new Error(readFileSync(`${logOf(name)}.error`, "utf8"));
      }
      agents.set(name, runAgent(name));
      const { publicKey } = await world.main.until(
        ({ machines }) => machines.find(({ id }) => id === name)?.missingKey,
        `the key of ${name}`,
      );
      await world.main.post("/api/machines/save-key", { id: name, publicKey });
      await world.main.until(
        ({ machines }) => !machines.find(({ id }) => id === name)?.missingKey,
        `the key of ${name} in Git`,
      );
    },
    startAgent: (name: MachineName) => void agents.set(name, runAgent(name)),
    async stopAgent(name: MachineName) {
      agents.get(name)?.kill("SIGKILL");
      await agents.get(name)?.exited;
    },
    /** Lets no container start or go away on a machine until the answer is called. */
    holdDocker(name: MachineName, what: "wait" | "down-waits" = "wait") {
      const file = join(folderOf(name), what);
      writeFileSync(file, "");
      return () => rmSync(file, { force: true });
    },
    async stop() {
      isOver = true;
      await looking;
      for (const agent of agents.values()) agent.kill("SIGKILL");
      await home?.stop();
      await main?.stop();
      line.end();
      pushes.stop();
      await github.stop();
      rmSync(folder, { recursive: true, force: true });
    },
  };
  startMain();
  await world.main.logIn();
  return world;
}
