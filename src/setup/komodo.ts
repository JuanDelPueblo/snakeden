import { rm, stat } from "node:fs/promises";
import { join, posix } from "node:path";
import { Types } from "komodo_client";
import { Problem } from "../core/drivers.ts";
import { hideInLog, hideSecrets } from "../core/log.ts";
import {
  type Client,
  connect,
  plainText,
  requestProblem,
} from "../drivers/komodo/api.ts";
import { secretFiles } from "./layout.ts";
import { readSecrets, writeSecrets } from "./secrets.ts";
import {
  type KomodoPlace,
  machineFolder,
  type Setup,
  type Step,
} from "./types.ts";

export type DenPlace = {
  /** The den's Compose file in the config repo, for example "cloud-server/snakeden/compose.yaml". */
  file: string;
  /** The branch of the config repo. Default: main */
  branch?: () => Promise<string>;
  /** The seconds until SnakeDen has to be healthy. Default: 180 */
  patience?: number;
  /** Whether SnakeDen gets an administrator's rights in Komodo, which it needs to install apps. Default: no */
  installsApps?: () => Promise<boolean>;
};

/** The name of the user, the stack and the Compose project of the den. */
const den = "snakeden";

const makeAdmin = `Make the user "${den}" in Komodo an administrator, so that SnakeDen can install and remove apps`;

const deployIt = `Deploy it as the stack "${den}" in Komodo`;

const { Execute } = Types.PermissionLevel;
const { Inspect, Logs, Processes } = Types.SpecificPermission;

/** The rights from "First start" in docs/architecture.md. */
const rights: [
  Types.ResourceTarget["type"],
  specific: Types.SpecificPermission[],
][] = [
  ["Server", [Inspect, Logs, Processes]],
  ["Stack", [Inspect, Logs]],
  ["Deployment", [Inspect, Logs]],
  ["Swarm", []],
  ["Procedure", []],
  ["Action", []],
  ["Repo", []],
  ["ResourceSync", []],
];

const levels = [
  Types.PermissionLevel.None,
  Types.PermissionLevel.Read,
  Execute,
  Types.PermissionLevel.Write,
];

/** A deploy without it keeps the old container when only the machine list or the secrets have changed. */
const recreate = "--force-recreate";

/** The steps that set up a running Komodo, whether setup installed it or not. */
export function komodoSteps(
  setup: Setup,
  place: () => Promise<KomodoPlace>,
  denPlace: DenPlace,
): Step[] {
  const { answers, folder } = setup;
  const komodo = komodoAccess(setup, place);

  const findDenUser = async (client: Client) =>
    (await ask(client.read("ListUsers", {}))).find(
      ({ username }) => username === den,
    );

  /** Someone else may have given the user these rights. Setup never takes them away. */
  const lacksAdmin = async (user: Types.User) =>
    !user.admin && ((await denPlace.installsApps?.()) ?? false);

  const denKeyWorks = async (url: string) =>
    (await komodo.userOf(url, secretFiles.den))?.username === den;

  const source = async () => ({
    ...parseRepo(answers.repo),
    branch: (await denPlace.branch?.()) ?? "main",
  });

  const findRepos = async (client: Client) => {
    const wanted = await source();
    const all = await ask(client.read("ListFullRepos", {}));
    const same = all.filter(({ config }) => isSameRepo(config, wanted));
    // The one with the account of setup is the one that setup made.
    const repo =
      same.find(({ config }) => config?.git_account === wanted.account) ??
      same[0];
    return { wanted, all, repo };
  };

  const findAccount = async (client: Client, wanted: Source) =>
    (
      await ask(
        client.read("ListGitProviderAccounts", {
          domain: wanted.provider,
          username: wanted.account,
        }),
      )
    )[0];

  const tokenFor = ({ username }: Source) =>
    username ? `${username}:${answers.repoToken}` : answers.repoToken;

  const isCurrent = (
    account: Types.GitProviderAccount | undefined,
    wanted: Source,
  ) => account?.token === tokenFor(wanted) && account.https === wanted.https;

  const findStack = async (client: Client) => {
    const { repo } = await findRepos(client);
    const stack = (await ask(client.read("ListFullStacks", {}))).find(
      ({ name }) => name === den,
    );
    const isOurs = Boolean(
      stack && repo && readsFrom(stack, repo, denPlace.file),
    );
    return { repo, stack, isOurs };
  };

  const denContainers = async () =>
    (await projectContainers(setup, den)).map((container) => ({
      ...container,
      works:
        container.State.Status === "running" &&
        (container.State.Health?.Status ?? "healthy") === "healthy",
    }));

  return [
    {
      id: "komodo-key",
      title: "Let setup use Komodo",
      needed: async () =>
        (await komodo.admin()) ? [] : ["Create an API key for setup in Komodo"],
      async apply() {
        const { core, url, environment } = await komodo.start();
        if ((await komodo.userOf(url, secretFiles.komodoAdmin))?.admin) return;
        const username =
          answers.komodoAdmin ||
          environment.KOMODO_INIT_ADMIN_USERNAME ||
          "admin";
        const result = await setup.host.run([
          "docker",
          "exec",
          core,
          "km",
          "create",
          "api-key",
          `--for=${username}`,
          "snakeden-setup",
        ]);
        if (result.code !== 0) {
          const text = plainText(`${result.error}\n${result.out}`);
          throw new Problem(
            /no user found/i.test(text)
              ? `Komodo has no user "${username}". Set SNAKEDEN_KOMODO_ADMIN to the name of an administrator in Komodo.`
              : `Setup couldn't create an API key in Komodo. Look at the log of the container ${core}. The command said: ${lastLines(text, 5)}`,
          );
        }
        const made = parseKey(result.out);
        await writeSecrets(folder, secretFiles.komodoAdmin, made);
        const user = await komodo.userOf(url, secretFiles.komodoAdmin);
        if (!user?.admin) {
          // It would work forever, and its owner knows nothing of it. Only the key can remove itself.
          await connect(url, made.KOMODO_KEY, made.KOMODO_SECRET)
            .auth.manage("DeleteApiKey", { key: made.KOMODO_KEY })
            .catch(() => {});
          await rm(join(folder, secretFiles.komodoAdmin), { force: true });
          throw new Problem(
            `The user "${username}" isn't an active administrator in Komodo. Set SNAKEDEN_KOMODO_ADMIN to the name of one.`,
          );
        }
      },
    },
    {
      id: "komodo-server",
      title: "Wait for this machine in Komodo",
      async needed() {
        const client = await komodo.admin();
        const server = client && (await findServer(setup, client));
        return server?.info.state === Types.ServerState.Ok
          ? []
          : [
              `Wait until Komodo can reach the server "${server?.name ?? answers.machine}"`,
            ];
      },
      async apply() {
        const { client } = await komodo.start(true);
        let server: Types.ServerListItem | undefined;
        const isReached = await waitFor(120, async () => {
          server = await findServer(setup, client);
          return server?.info.state === Types.ServerState.Ok;
        });
        if (isReached) return;
        if (!server) {
          throw new Problem(
            `Komodo has no server. Add this machine as "${answers.machine}" under Servers in Komodo.`,
          );
        }
        throw new Problem(
          server.info.state === Types.ServerState.Disabled
            ? `The server "${server.name}" is disabled in Komodo. Enable it there.`
            : `Komodo can't reach the server "${server.name}". Look at the log of the Periphery container on this machine.${
                server.info.err
                  ? ` Komodo says: ${plainText(server.info.err.error)}`
                  : ""
              }`,
        );
      },
    },
    {
      id: "komodo-user",
      title: "Give SnakeDen a user in Komodo",
      async needed() {
        const access = await komodo.access();
        const user = access && (await findDenUser(access.client));
        if (!user) {
          return [
            `Create the user "${den}" in Komodo, with an API key`,
            ...((await denPlace.installsApps?.()) ? [makeAdmin] : []),
          ];
        }
        return [
          ...(user.enabled ? [] : [`Enable the user "${den}" in Komodo`]),
          ...(user.create_server_permissions || user.admin
            ? []
            : [`Let the user "${den}" in Komodo add machines`]),
          ...missingRights(user).map(
            ({ type }) =>
              `Give the user "${den}" in Komodo its rights for ${type}`,
          ),
          ...((await lacksAdmin(user)) ? [makeAdmin] : []),
          ...((await denKeyWorks(access.url))
            ? []
            : [`Create an API key for the user "${den}" in Komodo`]),
        ];
      },
      async apply() {
        const { client, url } = await komodo.start(true);
        const user =
          (await findDenUser(client)) ??
          (await ask(
            client.write("CreateServiceUser", {
              username: den,
              description: "SnakeDen reads and controls Komodo with it.",
            }),
          ));
        const user_id = idOf(user);
        if (!user.enabled || !(user.create_server_permissions || user.admin)) {
          await ask(
            client.write("UpdateUserBasePermissions", {
              user_id,
              enabled: true,
              // "Add machine" needs it.
              create_servers: true,
            }),
          );
        }
        for (const { type, permission } of missingRights(user)) {
          await ask(
            client.write("UpdatePermissionOnResourceType", {
              user_target: { type: "User", id: user_id },
              resource_type: type,
              permission,
            }),
          );
        }
        if (!(await denKeyWorks(url))) {
          if (user.config.type !== "Service") {
            throw new Problem(
              `The user "${den}" in Komodo isn't a service user, so setup can't create a key for it. Rename that user in Komodo.`,
            );
          }
          const { key, secret } = await ask(
            client.write("CreateApiKeyForServiceUser", { user_id, name: den }),
          );
          await writeSecrets(folder, secretFiles.den, {
            KOMODO_KEY: key,
            KOMODO_SECRET: secret,
          });
        }
        // Last, because Komodo doesn't change the other rights of an administrator.
        if (!(await lacksAdmin(user))) return;
        const own = await komodo.userOf(url, secretFiles.komodoAdmin);
        if (!own?.super_admin) {
          throw new Problem(
            `Only the first administrator of Komodo can make the user "${den}" an administrator, and setup uses "${own?.username}". Log in to Komodo as the first one, open Settings, then Users, choose "${den}" and press "Make Admin". If SnakeDen doesn't have to install apps, set SNAKEDEN_INSTALL_APPS=no instead.`,
          );
        }
        await ask(client.write("UpdateUserAdmin", { user_id, admin: true }));
      },
    },
    {
      id: "komodo-repo",
      title: "Connect Komodo to the config repo",
      async needed() {
        const client = await komodo.admin();
        if (!client) return ["Add the config repo and its token to Komodo"];
        const { wanted, repo } = await findRepos(client);
        const usesOurAccount =
          !repo || repo.config?.git_account === wanted.account;
        return [
          ...(usesOurAccount &&
          !isCurrent(await findAccount(client, wanted), wanted)
            ? [`Save the token of the config repo in Komodo`]
            : []),
          ...(repo ? [] : ["Add the config repo to Komodo"]),
        ];
      },
      async apply() {
        const { client } = await komodo.start(true);
        const { wanted, all, repo } = await findRepos(client);
        if (repo && repo.config?.git_account !== wanted.account) return;
        const old = await findAccount(client, wanted);
        if (!isCurrent(old, wanted)) {
          const account = {
            domain: wanted.provider,
            username: wanted.account,
            token: tokenFor(wanted),
            https: wanted.https,
          };
          await ask(
            old
              ? client.write("UpdateGitProviderAccount", {
                  id: idOf(old),
                  account,
                })
              : client.write("CreateGitProviderAccount", { account }),
          );
        }
        if (repo) return;
        await ask(
          client.write("CreateRepo", {
            name: all.some(({ name }) => name === "config")
              ? "snakeden-config"
              : "config",
            config: {
              git_provider: wanted.provider,
              git_https: wanted.https,
              git_account: wanted.account,
              repo: wanted.repo,
              branch: wanted.branch,
            },
          }),
        );
      },
    },
    {
      id: "den",
      title: "Start SnakeDen",
      async needed() {
        const containers = await denContainers();
        const works =
          containers.length > 0 && containers.every((one) => one.works);
        const client = await komodo.admin();
        if (!client) {
          return works
            ? ["Start SnakeDen again if its settings have changed"]
            : [deployIt];
        }
        const { stack, isOurs } = await findStack(client);
        if (!isOurs) {
          if (works) return [];
          if (stack) await refuseOtherServer(setup, client, stack);
          return [
            stack
              ? `Change the stack "${den}" in Komodo so that it reads ${denPlace.file} from the config repo, and start it`
              : deployIt,
          ];
        }
        if (!works) {
          await refuseOtherServer(setup, client, stack!);
          return [deployIt];
        }
        // The den reads the file only when it starts.
        const written = await stat(join(folder, secretFiles.den)).then(
          ({ mtimeMs }) => mtimeMs,
          () => Infinity,
        );
        const hasSecrets = containers.every(
          ({ State }) => Date.parse(State.StartedAt) > written,
        );
        return [
          ...(hasSecrets ? [] : ["Start SnakeDen again with its new secrets"]),
          ...((await isFromGit(client))
            ? []
            : ["Start SnakeDen again with what the config repo has now"]),
        ];
      },
      async apply() {
        const { client } = await komodo.start(true);
        const { repo, stack, isOurs } = await findStack(client);
        if (!repo) {
          throw new Problem(
            "Komodo doesn't have the config repo any more. Check the repos in Komodo.",
          );
        }
        if (stack) await refuseOtherServer(setup, client, stack);
        const args = stack?.config?.extra_args ?? [];
        if (!stack || !isOurs) {
          const server = await findServer(setup, client);
          if (!server) {
            throw new Problem(
              `Komodo has no server. Add this machine as "${answers.machine}" under Servers in Komodo.`,
            );
          }
          const config = stackConfig(server.id, idOf(repo), denPlace.file);
          await ask(
            stack
              ? client.write("UpdateStack", { id: idOf(stack), config })
              : client.write("CreateStack", { name: den, config }),
          );
        } else if (!args.includes(recreate)) {
          await ask(
            client.write("UpdateStack", {
              id: idOf(stack),
              config: { extra_args: [...args, recreate] },
            }),
          );
        }

        const update = await deploy(client);
        if (!update.success) {
          const failed = update.logs.filter(({ success }) => !success);
          const text = failed
            .map(({ stage, stdout, stderr }) =>
              // What comes after it helps only people who work on Komodo.
              `${stage}: ${stderr || stdout}`.replace(/\n\s*TRACE:[^]*/, ""),
            )
            .join("\n");
          throw new Problem(
            `Komodo couldn't start SnakeDen. It says:\n${await withoutSecrets(setup, lastLines(plainText(text), 20))}\nFix the reason.`,
          );
        }

        const isHealthy = await waitFor(denPlace.patience ?? 180, async () => {
          const containers = await denContainers();
          if (containers.some(({ RestartCount }) => RestartCount > 2)) {
            return "failed";
          }
          return containers.length > 0 && containers.every((one) => one.works);
        });
        if (isHealthy === true) return;
        const [container] = (await denContainers()).filter((one) => !one.works);
        if (!container) {
          throw new Problem(
            `Komodo started SnakeDen, but there's no container for it on this machine. Check the server of the stack "${den}" in Komodo.`,
          );
        }
        const { out, error } = await setup.host.run([
          "docker",
          "logs",
          "--tail",
          "20",
          container.Id,
        ]);
        const log = plainText(`${out}\n${error}`).trim();
        throw new Problem(
          log
            ? `SnakeDen started, but it doesn't work. Its log ends with:\n${await withoutSecrets(setup, log)}\nFix the reason.`
            : `SnakeDen started, but it doesn't work, and its log is empty. Look at the stack "${den}" in Komodo.`,
        );
      },
    },
  ];
}

/**
 * The name that Komodo has for this machine. Before setup has a key for Komodo, it's the name that
 * the answers give, so ask again after the step "komodo-key".
 */
export async function serverName(
  setup: Setup,
  place: () => Promise<KomodoPlace>,
): Promise<string> {
  const client = await komodoAccess(setup, place).admin();
  const server = client && (await findServer(setup, client));
  return server?.name ?? setup.answers.komodoServer ?? setup.answers.machine;
}

async function findServer(
  { answers }: Setup,
  client: Client,
): Promise<Types.ServerListItem | undefined> {
  const servers = await ask(client.read("ListServers", {}));
  const name = pickServer(
    servers.map((server) => server.name),
    answers.machine,
    answers.komodoServer,
  );
  return servers.find((server) => server.name === name);
}

export function pickServer(
  names: string[],
  machine: string,
  wanted?: string,
): string | undefined {
  const list = names.map((name) => `"${name}"`).join(", ");
  if (wanted) {
    if (names.length === 0 || names.includes(wanted)) return wanted;
    throw new Problem(
      `Komodo has no server "${wanted}". Set SNAKEDEN_KOMODO_SERVER to one of these: ${list}.`,
    );
  }
  const named =
    names.find((name) => name === machine) ??
    names.find((name) => machineFolder(name) === machineFolder(machine));
  if (named || names.length < 2) return named ?? names[0];
  throw new Problem(
    `Komodo has several servers, and none is named "${machine}". Set SNAKEDEN_KOMODO_SERVER to the one that is this machine: ${list}.`,
  );
}

type Container = {
  Id: string;
  RestartCount: number;
  State: { Status: string; StartedAt: string; Health?: { Status: string } };
  Config: { Env?: string[] | null };
  NetworkSettings: { Networks: Record<string, { IPAddress?: string }> };
};

type Core = {
  core: string;
  url: string;
  environment: Record<string, string>;
};
type Access = Core & { client: Client };

/** Finds Komodo Core and the key of setup for it. */
function komodoAccess(setup: Setup, place: () => Promise<KomodoPlace>) {
  // Komodo blocks this machine after a few wrong keys, so each is tried only once.
  const refused = new Set<string>();

  const find = async (): Promise<Core | undefined> => {
    const { core, network } = await place();
    const [container] = await inspect(setup, [core]);
    if (container?.State.Status !== "running") return undefined;
    const environment = Object.fromEntries(
      (container.Config.Env ?? []).map((line) => {
        const end = line.indexOf("=");
        return [line.slice(0, end), line.slice(end + 1)];
      }),
    );
    const networks = container.NetworkSettings.Networks;
    const address =
      networks[network]?.IPAddress ||
      Object.values(networks).find(({ IPAddress }) => IPAddress)?.IPAddress ||
      // It uses the network of the machine.
      "127.0.0.1";
    const url = `http://${address}:${environment.KOMODO_PORT || 9120}`;
    return { core, url, environment };
  };

  /** Whose key is in the file, or nothing when it doesn't work. */
  const userOf = async (
    url: string,
    file: string,
  ): Promise<Types.User | undefined> => {
    const { KOMODO_KEY: key, KOMODO_SECRET: secret } = await readSecrets(
      setup.folder,
      file,
    );
    if (!key || !secret || refused.has(`${key} ${secret}`)) return undefined;
    const answer = await fetch(`${url}/user`, {
      headers: { "X-Api-Key": key, "X-Api-Secret": secret },
      signal: AbortSignal.timeout(10_000),
    }).catch((error) => {
      throw new Problem(
        "Komodo doesn't answer. Look at the log of its Core container.",
        502,
        { cause: error },
      );
    });
    if (answer.status === 401 || answer.status === 403) {
      refused.add(`${key} ${secret}`);
      return undefined;
    }
    if (!answer.ok) {
      throw new Problem(
        answer.status === 429
          ? "Komodo blocks logins for a moment after too many wrong keys. Wait a minute."
          : `Komodo can't check a key (status ${answer.status}). Look at the log of its Core container.`,
      );
    }
    return (await answer.json()) as Types.User;
  };

  const withClient = async (core: Core): Promise<Access | undefined> => {
    if (!(await userOf(core.url, secretFiles.komodoAdmin))?.admin) {
      return undefined;
    }
    const { KOMODO_KEY = "", KOMODO_SECRET = "" } = await readSecrets(
      setup.folder,
      secretFiles.komodoAdmin,
    );
    return { ...core, client: connect(core.url, KOMODO_KEY, KOMODO_SECRET) };
  };

  /** Nothing while Core doesn't run, still starts, or has no key for setup. */
  const access = async (): Promise<Access | undefined> => {
    const core = await find();
    return core && (await isAnswering(core.url)) ? withClient(core) : undefined;
  };

  /** Waits for a Core that has just been started. */
  async function start(needsKey: true): Promise<Access>;
  async function start(needsKey?: false): Promise<Core>;
  async function start(needsKey = false): Promise<Core> {
    let core: Core | undefined;
    const isUp = await waitFor(120, async () => {
      core = await find();
      return core !== undefined && (await isAnswering(core.url));
    });
    if (!core || !isUp) {
      throw new Problem(
        "Komodo doesn't answer. Look at the log of its Core container.",
      );
    }
    if (!needsKey) return core;
    const found = await withClient(core);
    if (!found) {
      throw new Problem(
        "Komodo doesn't accept the key of setup any more. Check that its administrator is still enabled in Komodo.",
      );
    }
    return found;
  }

  return {
    access,
    admin: async () => (await access())?.client,
    start,
    userOf,
  };
}

/** Komodo opens its port only when its first start is complete. */
const isAnswering = (url: string): Promise<boolean> =>
  fetch(url, { signal: AbortSignal.timeout(5000) }).then(
    ({ status }) => status < 500,
    () => false,
  );

const dockerProblem = (error: string) =>
  new Problem(
    `Docker doesn't answer. Check that it's running. It says: ${lastLines(error, 3)}`,
  );

async function inspect(setup: Setup, names: string[]): Promise<Container[]> {
  if (names.length === 0) return [];
  const { code, out, error } = await setup.host.run([
    "docker",
    "container",
    "inspect",
    ...names,
  ]);
  if (code !== 0 && !/no such container/i.test(error)) {
    throw dockerProblem(error);
  }
  return JSON.parse(out.trim() || "[]") as Container[];
}

async function projectContainers(
  setup: Setup,
  project: string,
): Promise<Container[]> {
  const { code, out, error } = await setup.host.run([
    "docker",
    "ps",
    "-aq",
    "--filter",
    `label=com.docker.compose.project=${project}`,
  ]);
  if (code !== 0) throw dockerProblem(error);
  return inspect(setup, out.split("\n").filter(Boolean));
}

/** Komodo's log lines can come before the key. */
export function parseKey(out: string): {
  KOMODO_KEY: string;
  KOMODO_SECRET: string;
} {
  for (const [text] of out.matchAll(/\{[^{}]*\}/g)) {
    try {
      const { key, secret } = JSON.parse(text) as Record<string, unknown>;
      if (typeof key === "string" && typeof secret === "string") {
        return { KOMODO_KEY: key, KOMODO_SECRET: secret };
      }
    } catch {
      // It was a part of a log line.
    }
  }
  throw new Problem(
    "Komodo didn't give setup an API key. Check that Komodo is version 2.3 or later.",
  );
}

/** The rights that the user doesn't have. Rights that somebody added stay. */
export function missingRights(user: Types.User): {
  type: Types.ResourceTarget["type"];
  permission: Types.PermissionLevelAndSpecifics;
}[] {
  if (user.admin) return [];
  return rights.flatMap(([type, specific]) => {
    const has = user.all?.[type] ?? Types.PermissionLevel.None;
    const { level, specific: extra } =
      typeof has === "string" ? { level: has, specific: [] } : has;
    const isEnough = levels.indexOf(level) >= levels.indexOf(Execute);
    if (isEnough && specific.every((one) => extra.includes(one))) return [];
    return {
      type,
      permission: {
        level: isEnough ? level : Execute,
        specific: [...new Set([...extra, ...specific])],
      },
    };
  });
}

export type Source = {
  provider: string;
  https: boolean;
  /** What comes after the domain. */
  repo: string;
  /** The name of the account in Komodo. */
  account: string;
  /**
   * The user name in the address, for a Git provider that wants a certain one. Komodo sends "token"
   * otherwise, whatever the account is called.
   */
  username?: string;
};

export function parseRepo(address: string): Source {
  if (/^[\w.-]+\/[\w.-]+$/.test(address)) {
    return {
      provider: "github.com",
      https: true,
      repo: address,
      account: den,
    };
  }
  const url = URL.canParse(address) ? new URL(address) : undefined;
  const repo = url?.pathname.replace(/^\/+|\/+$/g, "");
  if (!url || !repo || !/^https?:$/.test(url.protocol)) {
    throw new Problem(
      "Setup doesn't understand the address of the config repo. Set SNAKEDEN_REPO to owner/name on GitHub, or to an address that starts with https://.",
    );
  }
  const username = decodeURIComponent(url.username);
  return {
    provider: url.host,
    https: url.protocol === "https:",
    repo,
    account: username || den,
    ...(username && { username }),
  };
}

function isSameRepo(
  config: Types.RepoConfig | undefined,
  wanted: Source & { branch: string },
): boolean {
  const plain = (repo = "") => repo.replace(/\.git$/, "").toLowerCase();
  return (
    config !== undefined &&
    (config.git_provider || "github.com") === wanted.provider &&
    plain(config.repo) === plain(wanted.repo) &&
    (config.branch || "main") === wanted.branch &&
    !config.commit
  );
}

function readsFrom(stack: Types.Stack, repo: Types.Repo, file: string) {
  const {
    linked_repo,
    files_on_host,
    run_directory = "",
    file_paths = [],
  } = stack.config ?? {};
  return (
    !files_on_host &&
    (linked_repo === idOf(repo) || linked_repo === repo.name) &&
    posix.join(run_directory, file_paths[0] ?? "compose.yaml") === file
  );
}

/** Also resets what would win over the linked repo in a stack that exists. */
const stackConfig = (server_id: string, linked_repo: string, file: string) => ({
  server_id,
  swarm_id: "",
  linked_repo,
  files_on_host: false,
  file_contents: "",
  run_directory: posix.dirname(file),
  file_paths: [posix.basename(file)],
  // Komodo then compares this file with Git too.
  config_files: [
    { path: "machines.toml", requires: Types.StackFileRequires.Restart },
  ],
  project_name: den,
  auto_pull: false,
  extra_args: [recreate],
});

/** A den on another machine isn't moved here. */
async function refuseOtherServer(
  setup: Setup,
  client: Client,
  stack: Types.Stack,
) {
  const id = stack.config?.server_id;
  if (!id) return;
  const server = await findServer(setup, client);
  if (!server || id === server.id || id === server.name) return;
  const servers = await ask(client.read("ListServers", {}));
  const other = servers.find((one) => one.id === id)?.name ?? id;
  throw new Problem(
    `Komodo already has a stack "${den}" on the server "${other}". Use that SnakeDen, or delete the stack in Komodo.`,
  );
}

let lastRefresh = 0;

/** Whether the files of the last deploy are the ones that Git has now. */
async function isFromGit(client: Client): Promise<boolean> {
  // For 5 seconds, Komodo gives the last answer from Git again. A new commit wouldn't show.
  await Bun.sleep(Math.max(0, lastRefresh + 5500 - Date.now()));
  try {
    await client.write("RefreshStackCache", { stack: den });
  } catch {
    // Git doesn't answer. The deploy then says why.
    return false;
  } finally {
    lastRefresh = Date.now();
  }
  const { info } = await ask(client.read("GetStack", { stack: den }));
  if (!info?.remote_contents?.length || info.remote_errors?.length) {
    return false;
  }
  const plain = (files: { path: string; contents: string }[] = []) =>
    JSON.stringify(files.map(({ path, contents }) => [path, contents]).sort());
  return plain(info.deployed_contents) === plain(info.remote_contents);
}

async function deploy(client: Client): Promise<Types.Update> {
  let update = await ask(client.execute("DeployStack", { stack: den }));
  const id = idOf(update);
  const isDone = await waitFor(900, async () => {
    if (update.status === Types.UpdateStatus.Complete) return true;
    // One lost answer doesn't matter.
    update = await client.read("GetUpdate", { id }).catch(() => update);
    return update.status === Types.UpdateStatus.Complete;
  });
  if (isDone) return update;
  throw new Problem(
    `Komodo still hasn't finished starting SnakeDen after 15 minutes. Look at the stack "${den}" in Komodo.`,
  );
}

/** Asks until the answer isn't false. */
async function waitFor<T>(
  seconds: number,
  check: () => Promise<T>,
): Promise<T> {
  const end = Date.now() + seconds * 1000;
  for (;;) {
    const answer = await check();
    if (answer || Date.now() > end) return answer;
    await Bun.sleep(1000);
  }
}

/** Komodo's client rejects with an object that isn't an error. */
function ask<T>(request: Promise<T>): Promise<T> {
  return request.catch((error) => {
    throw requestProblem(error, "A request from setup to Komodo failed.");
  });
}

function idOf({ _id }: { _id?: Types.MongoId }): string {
  if (_id) return _id.$oid;
  throw new Problem(
    "Komodo gave an answer that setup doesn't understand. Check for an update of SnakeDen.",
  );
}

const lastLines = (text: string, count: number) =>
  text.trim().split("\n").slice(-count).join("\n");

/** The log of the den and the messages of Git can hold a secret. */
async function withoutSecrets(setup: Setup, text: string): Promise<string> {
  const secrets = [
    setup.answers.repoToken,
    ...Object.values(await readSecrets(setup.folder, secretFiles.den)),
  ];
  hideInLog([...secrets, ...secrets.map(encodeURIComponent)]);
  return hideSecrets(text);
}
