import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Types } from "komodo_client";
import {
  komodoSteps,
  missingRights,
  parseKey,
  parseRepo,
  pickServer,
  serverName,
} from "./komodo.ts";
import { secretFiles } from "./layout.ts";
import { readSecrets, writeSecrets } from "./secrets.ts";
import { apply, plan } from "./steps.ts";
import type { Answers, Setup } from "./types.ts";

const id = (value: string) => ({ _id: { $oid: value } });
// oxlint-disable-next-line typescript/no-explicit-any
type Fields = Record<string, any>;

let folder: string;
let sleep: ReturnType<typeof spyOn>;
let komodo: ReturnType<typeof startKomodo>;

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), "setuptest-"));
  komodo = startKomodo();
  sleep = spyOn(Bun, "sleep").mockResolvedValue(undefined);
});
afterEach(async () => {
  sleep.mockRestore();
  await komodo.server.stop(true);
  await rm(folder, { recursive: true, force: true });
});

/** A pretend Komodo and Docker, with only what the steps use. */
function startKomodo() {
  const state = {
    isRunning: true,
    username: "admin",
    keys: {} as Record<string, string>,
    checks: 0,
    commands: [] as string[][],
    changes: [] as string[],
    servers: [
      { id: "s1", name: "Cloud server", info: { state: "Ok" } },
    ] as Fields[],
    users: [
      {
        ...id("u1"),
        username: "admin",
        enabled: true,
        admin: true,
        super_admin: true,
      },
    ] as Fields[],
    accounts: [] as Fields[],
    repos: [] as Fields[],
    stacks: [] as Fields[],
    git: "services: {}",
    deployFails: "",
    container: undefined as undefined | { startedAt: number; health: string },
    log: "",
  };
  const file = () => [{ path: "compose.yaml", contents: state.git }];
  const newKey = (username: string) => {
    const key = `K_${Object.keys(state.keys).length}`;
    state.keys[key] = username;
    return { key, secret: "S_secret-of-a-key" };
  };
  const answer: Record<string, (params: Fields) => unknown> = {
    ListServers: () => state.servers,
    ListUsers: () => state.users,
    ListFullRepos: () => state.repos,
    ListFullStacks: () => state.stacks,
    ListGitProviderAccounts: ({ domain, username }) =>
      state.accounts.filter(
        (one) => one.domain === domain && one.username === username,
      ),
    GetStack: () => state.stacks[0],
    GetUpdate: () => update(),
    RefreshStackCache() {
      state.stacks[0]!.info.remote_contents = file();
      return {};
    },
    CreateServiceUser({ username }) {
      const user = {
        ...id("u2"),
        username,
        enabled: true,
        create_server_permissions: false,
        config: { type: "Service" },
        all: {},
      };
      state.users.push(user);
      return user;
    },
    UpdatePermissionOnResourceType({ resource_type, permission }) {
      state.users[1]!.all[resource_type] = permission;
      return {};
    },
    UpdateUserBasePermissions({ enabled, create_servers }) {
      Object.assign(state.users[1]!, {
        enabled,
        create_server_permissions: create_servers,
      });
      return {};
    },
    UpdateUserAdmin({ admin }) {
      state.users[1]!.admin = admin;
      return {};
    },
    CreateApiKeyForServiceUser: () => newKey("snakeden"),
    CreateGitProviderAccount: ({ account }) =>
      state.accounts.push({ ...id("a1"), ...account }),
    UpdateGitProviderAccount: ({ account }) =>
      Object.assign(state.accounts[0]!, account),
    CreateRepo: ({ name, config }) =>
      state.repos.push({ ...id("r9"), name, config }),
    CreateStack: ({ name, config }) =>
      state.stacks.push({ ...id("k1"), name, config, info: {} }),
    UpdateStack: ({ config }) => Object.assign(state.stacks[0]!.config, config),
    DeployStack() {
      if (!state.deployFails) {
        state.stacks[0]!.info.deployed_contents = file();
        state.container = {
          startedAt: Date.now() + 5,
          health: "healthy",
        };
      }
      return update();
    },
  };
  const update = () => ({
    ...id("d1"),
    status: "Complete",
    success: !state.deployFails,
    logs: [
      { stage: "Clone", success: true, stdout: "fine", stderr: "" },
      {
        stage: "Compose Up",
        success: !state.deployFails,
        stdout: "",
        stderr: state.deployFails,
      },
    ],
  });
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname === "/") return new Response("Komodo");
      const username = state.keys[request.headers.get("x-api-key") ?? ""];
      if (pathname === "/user") state.checks++;
      if (!username) return new Response("{}", { status: 401 });
      if (pathname === "/user") {
        return Response.json(
          state.users.find((user) => user.username === username),
        );
      }
      if (pathname === "/auth/manage/DeleteApiKey") {
        delete state.keys[((await request.json()) as Fields).key];
        return Response.json({});
      }
      const [, kind, type = ""] = pathname.split("/");
      if (kind !== "read" && type !== "RefreshStackCache") {
        state.changes.push(type);
      }
      return Response.json(await answer[type]!(await request.json()));
    },
  });

  const run = (command: string[]) => {
    state.commands.push(command);
    const text = command.join(" ");
    const done = (out: string) => ({ code: 0, out, error: "" });
    if (text === "docker container inspect core") {
      if (!state.isRunning) {
        return {
          code: 1,
          out: "[]\n",
          error: "Error: No such container: core",
        };
      }
      return done(
        JSON.stringify([
          {
            State: { Status: "running" },
            Config: {
              Env: [
                `KOMODO_PORT=${server.port}`,
                `KOMODO_INIT_ADMIN_USERNAME=${state.username}`,
              ],
            },
            NetworkSettings: {
              Networks: { proxy: { IPAddress: "127.0.0.1" } },
            },
          },
        ]),
      );
    }
    if (text.startsWith("docker exec core km")) {
      const name = /--for=(\S+)/.exec(text)![1]!;
      if (!state.users.some(({ username }) => username === name)) {
        return {
          code: 1,
          out: "",
          error: "ERROR: No user found with given username",
        };
      }
      return done(
        `INFO {"level":"x"}\n${JSON.stringify(newKey(name), null, 2)}`,
      );
    }
    if (text.startsWith("docker ps"))
      return done(state.container ? "den\n" : "");
    if (text === "docker container inspect den") {
      return done(
        JSON.stringify([
          {
            Id: "den",
            RestartCount: state.container!.health === "healthy" ? 0 : 5,
            State: {
              Status: "running",
              StartedAt: new Date(state.container!.startedAt).toISOString(),
              Health: { Status: state.container!.health },
            },
          },
        ]),
      );
    }
    if (text.startsWith("docker logs")) return done(state.log);
    throw new Error(`Unexpected command: ${text}`);
  };
  return { state, server, run };
}

const place = async () => ({
  core: "core",
  url: "http://komodo-core:9120",
  network: "proxy",
});

const setup = (answers: Partial<Answers> = {}) =>
  ({
    answers: {
      machine: "Cloud server",
      repo: "example/homelab",
      repoToken: "token of the repo",
      ...answers,
    },
    folder,
    host: { run: async (command: string[]) => komodo.run(command) },
  }) as unknown as Setup;

const steps = (answers?: Partial<Answers>) =>
  komodoSteps(setup(answers), place, {
    file: "cloud-server/snakeden/compose.yaml",
    installsApps: async () => answers?.installApps ?? false,
  });
const run = (answers?: Partial<Answers>) => apply(steps(answers), () => {});

test("sets everything up, and has nothing to do afterwards", async () => {
  const { state } = komodo;
  expect(await run()).toBe(true);
  expect(state.accounts).toMatchObject([
    {
      domain: "github.com",
      username: "snakeden",
      token: "token of the repo",
      https: true,
    },
  ]);
  expect(state.repos).toMatchObject([
    { name: "config", config: { repo: "example/homelab", branch: "main" } },
  ]);
  expect(state.stacks[0]).toMatchObject({
    name: "snakeden",
    config: {
      server_id: "s1",
      linked_repo: "r9",
      run_directory: "cloud-server/snakeden",
      file_paths: ["compose.yaml"],
      project_name: "snakeden",
      auto_pull: false,
    },
  });
  const changes = state.changes.length;
  expect(await plan(steps())).toEqual([]);
  expect(state.changes).toHaveLength(changes);
});

test("says what it will do before Komodo is there, and changes nothing", async () => {
  komodo.state.isRunning = false;
  const planned = await plan(steps());
  expect(planned.map(({ step }) => step.id)).toEqual([
    "komodo-key",
    "komodo-server",
    "komodo-user",
    "komodo-repo",
    "den",
  ]);
  expect(komodo.state.changes).toEqual([]);
  expect(await serverName(setup(), place)).toBe("Cloud server");
});

test("never puts a key or a token into a command", async () => {
  await run();
  const commands = komodo.state.commands.flat().join(" ");
  expect(commands).not.toContain("S_secret");
  expect(commands).not.toContain("token of the repo");
});

test("asks for the administrator when Komodo doesn't know the user", async () => {
  komodo.state.username = "gone";
  await expect(run()).rejects.toThrow(/no user "gone".*SNAKEDEN_KOMODO_ADMIN/);
});

test("leaves no key behind for someone who isn't an administrator", async () => {
  const { state } = komodo;
  state.users.push({ ...id("u3"), username: "guest", enabled: true });
  await expect(run({ komodoAdmin: "guest" })).rejects.toThrow(
    'The user "guest" isn\'t an active administrator',
  );
  expect(state.keys).toEqual({});
  expect(await readSecrets(folder, secretFiles.komodoAdmin)).toEqual({});
});

test("replaces a key that Komodo refuses, and tries it only once", async () => {
  await writeSecrets(folder, secretFiles.komodoAdmin, {
    KOMODO_KEY: "K_old",
    KOMODO_SECRET: "S_old",
  });
  const all = steps();
  expect(await plan(all)).toHaveLength(5);
  expect(komodo.state.checks).toBe(1);
  await run();
  expect(await plan(steps())).toEqual([]);
});

test("adds only the right that is missing", async () => {
  await run();
  const user = komodo.state.users[1]!;
  user.all.Stack = { level: "Write", specific: ["Terminal"] };
  komodo.state.changes = [];
  await run();
  expect(komodo.state.changes).toEqual(["UpdatePermissionOnResourceType"]);
  expect(user.all.Stack).toEqual({
    level: "Write",
    specific: ["Terminal", "Inspect", "Logs"],
  });

  // Without it, "Add machine" can't set up apps on another machine.
  user.create_server_permissions = false;
  komodo.state.changes = [];
  await run();
  expect(komodo.state.changes).toEqual(["UpdateUserBasePermissions"]);
  expect(user.create_server_permissions).toBe(true);
});

test("makes the user an administrator only when it installs apps", async () => {
  await run();
  const user = komodo.state.users[1]!;
  expect(user.admin).toBeFalsy();
  komodo.state.changes = [];
  const wish = { installApps: true };
  expect(await plan(steps(wish))).toMatchObject([
    { sentences: [expect.stringContaining("an administrator, so that")] },
  ]);
  await run(wish);
  expect(komodo.state.changes).toEqual(["UpdateUserAdmin"]);
  expect(user.admin).toBe(true);
  expect(await plan(steps(wish))).toEqual([]);
  // Someone may have done it by hand.
  user.create_server_permissions = false;
  expect(await plan(steps())).toEqual([]);
});

test("a new user has its other rights before it's an administrator", async () => {
  const wish = { installApps: true };
  await run(wish);
  const { changes, users } = komodo.state;
  expect(users[1]).toMatchObject({
    admin: true,
    create_server_permissions: true,
  });
  expect(Object.keys(users[1]!.all)).toHaveLength(8);
  expect(changes.indexOf("UpdateUserAdmin")).toBeGreaterThan(
    changes.lastIndexOf("UpdatePermissionOnResourceType"),
  );
});

test("says who can make the user an administrator when setup can't", async () => {
  komodo.state.users[0]!.super_admin = false;
  await expect(run({ installApps: true })).rejects.toThrow(
    /setup uses "admin".*"Make Admin".*SNAKEDEN_INSTALL_APPS=no/,
  );
  expect(komodo.state.changes).not.toContain("UpdateUserAdmin");
  komodo.state.users[1]!.admin = true;
  await run({ installApps: true });
  expect(await plan(steps({ installApps: true }))).toEqual([]);
});

test("saves a new token of the config repo", async () => {
  await run();
  komodo.state.changes = [];
  await run({ repoToken: "another token" });
  expect(komodo.state.changes).toEqual(["UpdateGitProviderAccount"]);
  expect(komodo.state.accounts[0]!.token).toBe("another token");
});

test("gives Komodo the user name in the address of the repo", async () => {
  await run({ repo: "https://me@git.example.com/home/config" });
  expect(komodo.state.accounts).toMatchObject([
    { username: "me", token: "me:token of the repo" },
  ]);
  expect(
    await plan(steps({ repo: "https://me@git.example.com/home/config" })),
  ).toEqual([]);
});

test("uses a repo that Komodo has already", async () => {
  komodo.state.repos.push(
    { ...id("r1"), name: "config", config: { repo: "example/other" } },
    {
      ...id("r2"),
      name: "homelab",
      config: { repo: "Example/homelab.git", git_account: "someone" },
    },
  );
  await run();
  expect(komodo.state.repos).toHaveLength(2);
  expect(komodo.state.accounts).toEqual([]);
  expect(komodo.state.stacks[0]!.config.linked_repo).toBe("r2");
});

test("takes another name when config is a different repo", async () => {
  komodo.state.repos.push({
    ...id("r1"),
    name: "config",
    config: { repo: "example/homelab", branch: "old" },
  });
  await run();
  expect(komodo.state.repos[1]!.name).toBe("snakeden-config");
});

test("starts the den again after a change of its secrets or of Git", async () => {
  await run();
  komodo.state.container!.startedAt -= 60_000;
  expect(await plan(steps())).toMatchObject([
    { sentences: ["Start SnakeDen again with its new secrets"] },
  ]);
  await run();
  komodo.state.git = "services: { snakeden: {} }";
  expect(await plan(steps())).toMatchObject([
    { sentences: ["Start SnakeDen again with what the config repo has now"] },
  ]);
  await run();
  expect(await plan(steps())).toEqual([]);
});

test("leaves a den with other settings alone while it works", async () => {
  const { state } = komodo;
  state.stacks.push({
    ...id("k7"),
    name: "snakeden",
    config: { server_id: "s1", file_contents: "services: {}" },
    info: {},
  });
  state.container = { startedAt: 0, health: "healthy" };
  await run();
  expect(state.changes).not.toContain("UpdateStack");
  state.container.health = "unhealthy";
  await run();
  expect(state.stacks[0]!.config).toMatchObject({
    file_contents: "",
    linked_repo: "r9",
  });
});

test("doesn't move a den from another server", async () => {
  komodo.state.servers.push({ id: "s2", name: "Home", info: { state: "Ok" } });
  komodo.state.stacks.push({
    ...id("k7"),
    name: "snakeden",
    config: { server_id: "s2" },
  });
  await expect(run()).rejects.toThrow(/on the server "Home"/);
});

test("shows why a deploy failed, without the secrets", async () => {
  await writeSecrets(folder, secretFiles.den, { DEN_PASSWORD: "short" });
  komodo.state.deployFails = "no access with token%20of%20the%20repo and short";
  const error = await run().catch((error: Error) => error);
  expect(String(error)).toContain(
    "Compose Up: no access with [hidden] and [hidden]",
  );
});

test("shows the log of a den that doesn't get healthy", async () => {
  await run();
  const { state } = komodo;
  state.git = "changed";
  state.log = "KOMODO_URL is missing";
  const deployed = steps().at(-1)!;
  const { container } = state;
  Object.defineProperty(state, "container", {
    get: () => ({ ...container, health: "unhealthy" }),
    set: () => {},
  });
  await expect(deployed.apply()).rejects.toThrow("KOMODO_URL is missing");
  state.log = "";
  await expect(deployed.apply()).rejects.toThrow("its log is empty. Look at");
});

test("picks the server that is this machine", () => {
  expect(pickServer(["home", "cloud-server"], "Cloud server")).toBe(
    "cloud-server",
  );
  expect(pickServer(["Local"], "Cloud server")).toBe("Local");
  expect(pickServer(["home", "nas"], "Cloud server", "nas")).toBe("nas");
  expect(pickServer([], "Cloud server")).toBeUndefined();
  expect(() => pickServer(["home", "nas"], "Cloud server")).toThrow(
    /SNAKEDEN_KOMODO_SERVER .*"home", "nas"/,
  );
  expect(() => pickServer(["home"], "Cloud server", "nas")).toThrow(/"home"/);
});

test("reads the address of the config repo", () => {
  expect(parseRepo("example/homelab")).toEqual({
    provider: "github.com",
    https: true,
    repo: "example/homelab",
    account: "snakeden",
  });
  expect(parseRepo("http://me@git.example.com:3000/home/config.git")).toEqual({
    provider: "git.example.com:3000",
    https: false,
    repo: "home/config.git",
    account: "me",
    username: "me",
  });
  expect(() => parseRepo("git@example.com:home/config")).toThrow(
    "SNAKEDEN_REPO",
  );
});

test("finds the key after log lines", () => {
  expect(
    parseKey('INFO {"a":1}\n{x}\n{\n  "key": "K",\n  "secret": "S"\n}\n'),
  ).toEqual({ KOMODO_KEY: "K", KOMODO_SECRET: "S" });
  expect(() => parseKey("nothing")).toThrow("2.3");
});

test("knows the rights that a plain level doesn't give", () => {
  const user = {
    all: { Server: "Execute", Swarm: "Execute", Repo: "Read" },
  } as unknown as Types.User;
  const missing = missingRights(user).map(({ type }) => type);
  expect(missing).toContain("Server");
  expect(missing).toContain("Repo");
  expect(missing).not.toContain("Swarm");
  expect(missingRights({ admin: true } as Types.User)).toEqual([]);
});
