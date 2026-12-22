import { join } from "node:path/posix";
import type { Types } from "komodo_client";
import {
  type AppInstalls,
  gitFile,
  type GitChange,
  type InstallSite,
  Problem,
  type Progress,
} from "../../core/drivers.ts";
import { learnAddress } from "./address.ts";
import {
  type Client,
  isLost,
  isMissing,
  isPassing,
  requestProblem,
} from "./api.ts";
import type { KnownApp } from "./apps.ts";
import {
  checkKeepsRunning,
  finish,
  longestArrival,
  StartedOlder,
  startWithNews,
  usefulPart,
  waitUntilHealthy,
} from "./changes.ts";
import {
  addDeclaration,
  cutDeclaration,
  type Declaration,
  declaredApps,
  waitingFor,
  writeDeclaration,
} from "./declaration.ts";
import { composeFiles, type ConfigRepo, pathInRepo } from "./files.ts";
import {
  createHelper,
  folderJobs,
  helperPrefix,
  isInside,
  type JobServer,
  nameOf,
  removeHelper,
} from "./jobs.ts";
import { readableName } from "./labels.ts";
import {
  findDataFolder,
  findLayout,
  type Layout,
  type Neighbour,
  placeDeclaration,
  type Source,
  type SyncPlace,
} from "./layout.ts";
import { inTurns, type MachineEntry } from "./read.ts";

const all = { limit: 0 };
const projectLabel = "com.docker.compose.project";
const isHelper = (name = "") => name.startsWith(helperPrefix);

type Server = JobServer & { machine: MachineEntry };
/** `server_id` is Komodo's id of its machine. */
type RepoApp = Neighbour & { server_id: string };

/** What Komodo has, as far as a new app on one machine is concerned. */
type Site = {
  server: Server;
  stacks: Types.StackListItem[];
  /** The apps on this machine and on others whose files are in the repository. */
  neighbours: RepoApp[];
  others: RepoApp[];
  syncs: SyncPlace[];
};

/** Makes apps from files in Git by way of Komodo, and takes them away again. */
export function appInstalls(
  client: Client,
  repo: ConfigRepo,
  machines: MachineEntry[],
  /** The apps as the den shows them. */
  knownApps: () => KnownApp[],
  /** Called after each change in Komodo. */
  onChange: () => void,
): AppInstalls & { tidy: () => Promise<void> } {
  const jobs = folderJobs(client, usersOf);
  const { name: repoName, provider = "github.com" } = repo;

  async function asked<T>(question: Promise<T>): Promise<T> {
    try {
      return await question;
    } catch (error) {
      throw requestProblem(error);
    }
  }

  async function reach(machineId: string): Promise<Server> {
    const machine = machines.find(({ id }) => id === machineId);
    if (!machine) throw new Problem("This machine doesn't exist anymore.", 404);
    const servers = await asked(client.read("ListServers", all));
    const server = servers.find(({ name }) => name === machine.komodoServer);
    if (!server) {
      throw new Problem(
        `Komodo doesn't know ${machine.name}. Correct komodo_server in the machine list.`,
        409,
      );
    }
    if (server.info.state !== "Ok" || server.info.err) {
      throw new Problem(
        `Komodo can't reach ${machine.name} now. Turn it on and try again.`,
        409,
      );
    }
    return { machineId, id: server.id, machine };
  }

  /** Everything that comes from the repository, on every machine. */
  async function readRepo() {
    const [stacks, fullStacks, repos, syncs] = await asked(
      Promise.all([
        client.read("ListStacks", all),
        client.read("ListFullStacks", all),
        client.read("ListFullRepos", all),
        client.read("ListFullResourceSyncs", all),
      ]),
    );
    const linkedTo = (id = "") => repos.find(({ _id }) => _id?.$oid === id);
    const apps = stacks.flatMap((stack) => {
      const config = fullStacks.find(({ name }) => name === stack.name)?.config;
      if (!config || stack.template || isHelper(stack.name)) return [];
      const linked = linkedTo(config.linked_repo);
      const files = composeFiles(repo, stack.info, config, linked);
      if (files.length === 0) return [];
      const { branch } = stack.info;
      const start = gitFile(repoName, branch, "");
      const source: Source = linked
        ? { linked_repo: linked.name }
        : {
            ...(config.git_provider !== "github.com" && {
              git_provider: config.git_provider,
            }),
            ...(!config.git_https && { git_https: false }),
            ...(config.git_account && { git_account: config.git_account }),
            repo: config.repo ?? repoName,
            branch,
          };
      const paths = files.map((file) => file.slice(start.length));
      const { server_id } = stack.info;
      return { name: stack.name, paths, branch, source, server_id };
    });
    const sources = syncs.flatMap((sync) => {
      const { config, info, name, template } = sync;
      if (template || !config || config.files_on_host) return [];
      const linked = linkedTo(config.linked_repo);
      const from = linked?.config ?? config;
      const isOurs =
        from.repo?.toLowerCase() === repoName.toLowerCase() &&
        from.git_provider === provider &&
        !from.commit;
      if (!isOurs || !config.include_resources) return [];
      return {
        id: name,
        branch: from.branch,
        resourcePath: config.resource_path ?? [],
        tags: config.match_tags ?? [],
        files: filesOf(info),
      } satisfies SyncPlace;
    });
    return { stacks, fullStacks, repos, syncs, apps, sources };
  }

  async function look(machineId: string): Promise<Site> {
    const [server, { stacks, apps, sources }] = await Promise.all([
      reach(machineId),
      readRepo(),
    ]);
    const isHere = ({ server_id }: { server_id: string }) =>
      server_id === server.id;
    return {
      server,
      stacks,
      neighbours: apps.filter(isHere),
      others: apps.filter((app) => !isHere(app)),
      syncs: sources,
    };
  }

  /** Where the files of a new app go, or a `Problem` that says what is missing for that. */
  function needPlace(site: Site): { layout: Layout; sync: SyncPlace } {
    const { machine } = site.server;
    const layout = findLayout(site.neighbours);
    if (!layout) {
      const byMachine = Map.groupBy(site.others, ({ server_id }) => server_id);
      const example = [...byMachine.values()]
        .map(findLayout)
        .find((one) => one !== undefined);
      throw new Problem(
        `SnakeDen doesn't know where the files of ${machine.name} belong in ${repoName}, because no app there has a folder of its own in it. Add a first app by hand, ${
          example
            ? `like the ones in ${example.parent || repoName}`
            : "for example as home/films/compose.yaml"
        }, and the next ones go next to it.`,
        409,
      );
    }
    const names = new Set(site.neighbours.map(({ name }) => name));
    const readable = site.syncs
      .filter(
        (sync) =>
          sync.branch === layout.branch &&
          placeDeclaration(sync, layout, "app") !== undefined,
      )
      .map((sync) => ({
        sync,
        count: sync.files
          .flatMap(({ text }) => declaredApps(text))
          .filter(({ name }) => names.has(name)).length,
        isNext: placeDeclaration(sync, layout, "app")!,
      }))
      .sort(
        (a, b) =>
          b.count - a.count ||
          Number("file" in b.isNext) - Number("file" in a.isNext),
      );
    const [best] = readable;
    if (best) return { layout, sync: best.sync };
    throw new Problem(
      `Komodo doesn't read its config from ${repoName}, so a new app would be missing there. Open "Syncs" in Komodo and add one that reads the folder ${layout.parent || "."} of the branch ${layout.branch}.`,
      409,
    );
  }

  /** The files that a config source has read, as `gitFile` writes them. */
  const filesInGit = ({ files, branch }: SyncPlace) =>
    files.map(({ path, text }) => ({
      file: gitFile(repoName, branch, path),
      text,
    }));

  async function needAdmin() {
    // Komodo's client would wait for this answer forever.
    const user = await asked(
      Promise.race([
        client.getUser(),
        Bun.sleep(30_000).then(() => {
          throw new Problem("Komodo doesn't answer. Check that it's running.");
        }),
      ]),
    );
    if (user.admin) return;
    throw new Problem(
      "SnakeDen can't store passwords in Komodo, because only an admin can do that. In Komodo, open Settings, then Users, and make the user of SnakeDen's key an admin.",
      409,
    );
  }

  /** All containers of a machine. One that can't be looked at is a problem, unless `isRough`. */
  async function inspectAll(
    server: Pick<Server, "id" | "machineId">,
    isRough = false,
  ): Promise<Types.Container[]> {
    const list = await asked(
      client.read("ListContainers", { server: server.id }),
    );
    const found: Types.Container[] = [];
    await inTurns(list, async ({ name }) => {
      try {
        found.push(
          await client.read("InspectContainer", {
            server: server.id,
            container: name,
          }),
        );
      } catch (error) {
        // It can be gone since Komodo made the list.
        if (isMissing(error) || isRough) return;
        throw requestProblem(
          error,
          `Komodo can't look at ${name}, so nobody knows which files it uses.`,
        );
      }
    });
    // Komodo has an empty list too when the machine has just gone away.
    await reach(server.machineId);
    if (list.length === 0) {
      await client
        .read("InspectContainer", { server: server.id, container: "snakeden-" })
        .catch((error: unknown) => {
          if (!isMissing(error)) throw requestProblem(error);
        });
    }
    return found;
  }

  /** The looks that go on now, by machine. Someone who asks about every app at once shares one. */
  const looks = new Map<string, Promise<Types.Container[]>>();
  function inspectTogether(server: Server) {
    const known =
      looks.get(server.id) ??
      inspectAll(server).finally(() => looks.delete(server.id));
    looks.set(server.id, known);
    return known;
  }

  const projectOf = ({ Config }: Types.Container) =>
    Config?.Labels?.[projectLabel];
  const nameIn = ({ Name = "" }: Types.Container) => Name.replace(/^\//, "");

  /** The folder behind a place that Docker manages, when someone made it from a folder. */
  async function folderBehind(server: string, volume: string) {
    try {
      const { Options } = await client.read("InspectVolume", {
        server,
        volume,
      });
      const device = Options?.device;
      return device?.startsWith("/") ? device : undefined;
    } catch (error) {
      if (isMissing(error)) return undefined;
      throw requestProblem(
        error,
        "Komodo can't tell where Docker keeps the files of another app.",
      );
    }
  }

  async function usersOf(
    server: JobServer,
    path: string,
    isExcepted: (one: Types.Container) => boolean = () => false,
  ): Promise<string[]> {
    const containers = (await inspectAll(server)).filter(
      (one) => !isExcepted(one),
    );
    const users = new Set<string>();
    const behind = new Map<string, Promise<string | undefined>>();
    for (const container of containers) {
      if (isHelper(projectOf(container)) || isHelper(nameIn(container))) {
        continue;
      }
      for (const { Type, Name, Source } of container.Mounts ?? []) {
        let folder = Source;
        if (Type === "volume" && Name) {
          const known = behind.get(Name) ?? folderBehind(server.id, Name);
          behind.set(Name, known);
          folder = await known;
        }
        if (!folder || !isInside(folder, path)) continue;
        const name = nameIn(container);
        const app = knownApps().find(
          (one) =>
            one.machineId === server.machineId &&
            one.containers.some((own) => own.name === name),
        );
        users.add(app?.name ?? name);
      }
    }
    return [...users].sort();
  }

  /** What Komodo calls an app. One that isn't there yet, or not anymore, has the name from Git. */
  function komodoNameOf(appId: string) {
    const [, machineId = "", name = ""] = /^([^/]*)\/(.*)$/s.exec(appId) ?? [];
    const app = knownApps().find(({ id }) => id === appId);
    if (app && app.source !== "stack") {
      throw new Problem(`${app.name} isn't made from files in Git.`, 409);
    }
    return { machineId, name: app?.komodoName ?? name };
  }

  /** Asks for the list first, because Komodo 2.3 calls a missing entry a failure of its own. */
  async function findStack(name: string): Promise<Types.Stack | undefined> {
    const stacks = await asked(client.read("ListStacks", all));
    return stacks.some((stack) => stack.name === name)
      ? asked(client.read("GetStack", { stack: name }))
      : undefined;
  }

  const projectNameOf = ({ name, config, info }: Types.Stack) =>
    info?.deployed_project_name || config?.project_name || name;

  /** The containers of an app, running or not. */
  async function partsOf(server: Server, stack: Types.Stack) {
    const project = projectNameOf(stack);
    const containers = await inspectAll(server);
    return containers.filter((one) => projectOf(one) === project);
  }

  /** Tells the containers of an app from others, also for one that isn't made from files in Git. */
  async function partsFilter(appId: string) {
    const app = knownApps().find(({ id }) => id === appId);
    const names = new Set(app?.containers.map(({ name }) => name));
    let project: string | undefined;
    if (app?.source === "outside") project = app.komodoName;
    if (!app || app.source === "stack") {
      const { name } = komodoNameOf(appId);
      const stack = await findStack(name);
      project = stack ? projectNameOf(stack) : name;
    }
    return (one: Types.Container) =>
      names.has(nameIn(one)) ||
      (project !== undefined && projectOf(one) === project);
  }

  /** What an app without containers writes to when it's there. */
  async function lastPlaces(appId: string) {
    const app = knownApps().find(({ id }) => id === appId);
    if (app?.source === "deployment") {
      const { config } = await asked(
        client.read("GetDeployment", { deployment: app.komodoName }),
      );
      const volumes = (config?.volumes ?? "")
        .split("\n")
        .map((one) => one.trim());
      const service = { volumes: volumes.filter((one) => one.includes(":")) };
      return placesInConfig(JSON.stringify({ services: { service } }))!;
    }
    const stack = await findStack(komodoNameOf(appId).name);
    if (!stack) throw new Problem("This app doesn't exist anymore.", 404);
    const { info, config } = stack;
    const last = placesInConfig(info?.deployed_config ?? undefined);
    if (last) return last;
    // It never ran, so it has no files yet. These are the ones that it would get.
    const texts = [
      ...(info?.remote_contents ?? []).map(({ contents }) => contents),
      config?.file_contents ?? "",
    ];
    const places = texts.flatMap((text) => placesInConfig(text) ?? []);
    return {
      folders: places.flatMap(({ folders }) => folders),
      managed: places.flatMap(({ managed }) => managed),
    };
  }

  /** The entry of an app in Git, from a commit that `has` accepts. */
  async function findDeclared(
    name: string,
    has: (commit: string) => Promise<boolean>,
  ): Promise<Declaration | undefined> {
    const { sources } = await readRepo();
    for (const { id } of sources) {
      const info = await client
        .write("RefreshResourceSyncPending", { sync: id })
        .then((sync) => sync.info)
        // Another one may still have it.
        .catch(() => undefined);
      const commit = info?.pending_hash || info?.last_sync_hash || "";
      if (!commit || !(await has(commit))) continue;
      const entry = filesOf(info)
        .flatMap(({ text }) => declaredApps(text))
        .find((one) => one.name === name);
      if (entry) return entry;
    }
    return undefined;
  }

  async function waitFor<T>(
    find: () => Promise<T | undefined>,
    problem: () => string,
  ): Promise<T> {
    const end = Date.now() + longestArrival;
    for (;;) {
      try {
        const found = await find();
        if (found !== undefined) return found;
      } catch (error) {
        if (!isPassing(error)) throw requestProblem(error);
      }
      if (Date.now() > end) throw new Problem(problem());
      await Bun.sleep(3000);
    }
  }

  const filesFrom = (config: Partial<Types.StackConfig> = {}) => {
    const { file_paths = [] } = config;
    return (file_paths.length > 0 ? file_paths : ["compose.yaml"]).map((path) =>
      pathInRepo(config, path),
    );
  };

  /** Makes the entry in Komodo that Git declares, so that applying the config would change nothing. */
  async function makeStack(
    server: Server,
    name: string,
    has: (commit: string) => Promise<boolean>,
  ): Promise<void> {
    const taken = () =>
      new Problem(
        `Komodo has something else with the name ${name} already. Remove this install and choose another name.`,
        409,
      );
    const existing = await findStack(name);
    const entry = existing
      ? await findDeclared(name, has).catch(() => undefined)
      : await waitFor(
          () => findDeclared(name, has),
          () =>
            "Komodo doesn't see the new files in Git yet. Check its Git account and try again.",
        );
    if (existing) {
      const { apps } = await readRepo();
      const isOurs = apps.some(
        (one) => one.name === name && one.server_id === server.id,
      );
      const isSame =
        !entry ||
        Bun.deepEquals(filesFrom(entry.config), filesFrom(existing.config));
      if (!isOurs || !isSame) throw taken();
    } else {
      const { server: declared, ...config } = entry!.config ?? {};
      if (declared !== server.machine.komodoServer) throw taken();
      try {
        await client.write("CreateStack", {
          name,
          config: { ...config, server_id: declared },
        });
      } catch (error) {
        // The request may have arrived although its answer didn't.
        if (!isLost(error) || !(await findStack(name))) {
          throw requestProblem(error);
        }
      }
    }
    if (!entry) return;
    const { description = "", tags = [] } = entry;
    const stack = existing ?? (await findStack(name));
    const known = await asked(client.read("ListTags", {}));
    const ids = tags.map((tag) => known.find((one) => one.name === tag)?._id);
    const isSame =
      stack?.description === description &&
      Bun.deepEquals(
        stack.tags ?? [],
        ids.map((id) => id?.$oid),
      );
    if (isSame || !stack?._id) return;
    await asked(
      client.write("UpdateResourceMeta", {
        target: { type: "Stack", id: stack._id.$oid },
        description,
        tags,
      }),
    );
  }

  /** Waits until Komodo has a commit with the files, and tells which images they name. */
  async function waitForFiles(
    name: string,
    has: (commit: string) => Promise<boolean>,
  ): Promise<string[]> {
    let said = "";
    return waitFor(
      async () => {
        await client.write("RefreshStackCache", { stack: name });
        const { info } = await client.read("GetStack", { stack: name });
        said = usefulPart(info?.remote_errors?.[0]?.contents ?? "");
        const commit = info?.latest_hash;
        if (said || !commit || !(await has(commit))) return undefined;
        return (info.latest_services ?? []).flatMap(({ image }) => image || []);
      },
      () =>
        `Komodo doesn't see the files in Git. ${said ? `It says: ${said}` : "Check its Git account and try again."}`,
    );
  }

  async function startApp(
    server: Server,
    name: string,
    has: (commit: string) => Promise<boolean>,
    progress: Progress,
  ): Promise<void> {
    const app = {
      name: readableName(name),
      source: "stack",
      komodoName: name,
      server: server.id,
      isSecretive: true,
    } as const;
    const runsDen = knownApps().some(
      (one) => one.komodoName === name && one.runsDen,
    );
    let isLoaded = false;
    await startWithNews(async () => {
      const images = await waitForFiles(name, has);
      if (!isLoaded && (await missingImages(server, images)).length > 0) {
        progress.step("Downloading it");
        await finish(client, () =>
          client.execute("PullStack", { stack: name }),
        );
      }
      isLoaded = true;
      progress.step("Starting it", { restartsDen: runsDen });
      try {
        await finish(client, () =>
          client.execute("DeployStack", { stack: name, auto_pull: false }),
        );
      } catch (error) {
        // Docker repeats a part of a password that it can't read.
        const isAboutSecrets =
          error instanceof Problem && /\.env\b/.test(error.message);
        throw isAboutSecrets
          ? new Problem(
              "Docker can't read one of the app's passwords. Choose one without special characters.",
              409,
            )
          : error;
      }
      const { info } = await asked(client.read("GetStack", { stack: name }));
      if (!info?.deployed_hash || !(await has(info.deployed_hash))) {
        throw new StartedOlder(
          "Komodo started it with older files. Try again.",
        );
      }
    });
    progress.step("Checking its health");
    await checkKeepsRunning(client, app);
    await waitUntilHealthy(client, app);
  }

  async function missingImages(
    server: Pick<Server, "id">,
    images: string[],
  ): Promise<string[]> {
    const missing: string[] = [];
    await inTurns([...new Set(images)], async (image) => {
      try {
        await client.read("InspectImage", { server: server.id, image });
      } catch (error) {
        if (!isMissing(error)) throw requestProblem(error);
        missing.push(image);
      }
    });
    return missing;
  }

  /** So that the config sources on screen don't show the app as something that is still to be made. */
  async function refreshSyncs() {
    const { sources } = await readRepo();
    for (const { id } of sources) {
      await client.write("RefreshResourceSyncPending", { sync: id });
    }
  }

  async function changing<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      throw requestProblem(error);
    } finally {
      onChange();
    }
  }

  return {
    tidy: () => jobs.tidy(),

    async site(machineId) {
      const composeFile = (name: string) =>
        gitFile(repoName, "main", join(name, "compose.yaml"));
      try {
        await needAdmin();
        const site = await look(machineId);
        const { layout } = needPlace(site);
        const { parent, branch, fileName } = layout;
        const [containers, deployments, everywhere] = await Promise.all([
          inspectAll(site.server, true),
          asked(client.read("ListDeployments", all)),
          asked(client.read("ListAllContainers", all)),
        ]);
        const { address, notes } = learnAddress(
          containers.map((one) => ({
            app: projectOf(one) ?? nameIn(one),
            image: one.Config?.Image ?? "",
            labels: one.State?.Running ? (one.Config?.Labels ?? {}) : {},
            networks: Object.keys(one.NetworkSettings?.Networks ?? {}),
          })),
        );
        const inParent = [...site.neighbours, ...site.others].flatMap(
          ({ paths }) => paths,
        );
        const declared = site.syncs.flatMap(({ files }) => files);
        const start = parent && `${parent}/`;
        const folders = [...inParent, ...declared.map(({ path }) => path)]
          .filter((path) => path.startsWith(start))
          .flatMap((path) => {
            const [folder, ...rest] = path.slice(start.length).split("/");
            return rest.length > 0 ? [folder!] : [];
          });
        const taken = [
          ...site.stacks.map(({ name }) => name),
          ...deployments.map(({ name }) => name),
          ...everywhere.map((one) => one.compose_project ?? ""),
          ...containers.map((one) => projectOf(one) ?? ""),
          ...declared
            .flatMap(({ text }) => declaredApps(text))
            .map(({ name }) => name),
          ...folders,
        ].map((name) => String(name).toLowerCase());
        return {
          takenNames: [...new Set(taken)]
            .filter((name) => name && !isHelper(name))
            .sort(),
          composeFile: (name) =>
            gitFile(repoName, branch, join(parent, name, fileName)),
          address,
          dataFolder: findDataFolder(foldersByApp(containers)) ?? "/srv/apps",
          ...(notes.length > 0 && { notes }),
        } satisfies InstallSite;
      } catch (error) {
        const { message } = requestProblem(error);
        return { problem: message, takenNames: [], composeFile };
      }
    },

    async plan({ machineId, name, secrets }, read) {
      const site = await look(machineId);
      const { layout, sync } = needPlace(site);
      const text = writeDeclaration({
        name,
        server: site.server.machine.komodoServer,
        tags: sync.tags,
        folder: join(layout.parent, name),
        fileName: layout.fileName,
        source: layout.source,
        secrets,
      });
      const place = placeDeclaration(sync, layout, name)!;
      if ("file" in place) {
        const file = gitFile(repoName, layout.branch, place.file);
        if (await read(file)) {
          throw new Problem(
            `Git has a file ${place.file} already. Choose another name.`,
            409,
          );
        }
        return [{ file, text }];
      }
      const shared = await Promise.all(
        place.shared.map((path) =>
          read(gitFile(repoName, layout.branch, path)),
        ),
      );
      const names = new Set(site.neighbours.map((one) => one.name));
      const countIn = (content: string) =>
        declaredApps(content).filter((one) => names.has(one.name)).length;
      const [best] = shared
        .filter((one) => one !== undefined)
        .sort((a, b) => countIn(b.text) - countIn(a.text));
      const next = best && addDeclaration(best.text, text);
      if (!best || !next) {
        throw new Problem(
          `SnakeDen can't add the app to ${best ? best.file.replace(/^[^:]*:/, "") : place.shared[0]} without changing something else in it. Let Komodo read a folder instead of this one file.`,
          409,
        );
      }
      return [{ file: best.file, text: next }];
    },

    async findSecrets(names, mark) {
      const variables = await asked(client.read("ListVariables", {}));
      return new Map(
        names.flatMap((name) => {
          const found = variables.find((one) => one.name === name);
          return found ? [[name, isMarked(found, mark)] as const] : [];
        }),
      );
    },

    async addSecrets(values, mark) {
      const variables = await asked(client.read("ListVariables", {}));
      for (const [name, value] of Object.entries(values)) {
        if (variables.some((one) => one.name === name)) {
          throw new Problem(`There's a password named ${name} already.`, 409);
        }
        if (!isStorable(value)) {
          throw new Problem(
            "Komodo can't keep one of the passwords. Choose one without ', $ and \\, without a space before #, and without spaces around it.",
            409,
          );
        }
      }
      for (const [name, value] of Object.entries(values)) {
        try {
          await client.write("CreateVariable", {
            name,
            value,
            description: markOf(mark),
            is_secret: true,
          });
        } catch (error) {
          const isThere =
            isLost(error) &&
            (await asked(client.read("ListVariables", {}))).some(
              (one) => one.name === name && isMarked(one, mark),
            );
          if (isThere) continue;
          // Komodo repeats the value when it doesn't like it.
          throw isPassing(error) && isLost(error)
            ? requestProblem(error)
            : new Problem("Komodo refused to store one of the passwords.");
        }
      }
    },

    async removeSecrets(names, mark) {
      const variables = await asked(client.read("ListVariables", {}));
      for (const one of variables) {
        if (!names.includes(one.name) || !isMarked(one, mark)) continue;
        await asked(client.write("DeleteVariable", { name: one.name }));
      }
    },

    add({ machineId, name }, has, progress) {
      return changing(async () => {
        const server = await reach(machineId);
        const { name: own } = komodoNameOf(`${machineId}/${name}`);
        await makeStack(server, own, has);
        await startApp(server, own, has, progress);
        await refreshSyncs().catch(() => {
          // The next look at the config does the same.
        });
      });
    },

    async planRemoval(appId, read) {
      const { machineId, name } = komodoNameOf(appId);
      const { apps, sources, syncs } = await readRepo();
      const own = apps.find((app) => app.name === name);
      const usedByOthers = new Set(
        apps
          .filter((app) => app.name !== name)
          .flatMap(({ paths, branch }) =>
            paths.map((path) => gitFile(repoName, branch, path)),
          ),
      );
      const changes: GitChange[] = [];
      for (const path of own?.paths ?? []) {
        const file = gitFile(repoName, own!.branch, path);
        const now = usedByOthers.has(file) ? undefined : await read(file);
        if (now) changes.push({ file, seen: now.version });
      }

      const isDeclaredIn = (text: string) =>
        declaredApps(text).some((one) => one.name === name);
      const elsewhere = syncs.find(
        (sync) =>
          !sources.some(({ id }) => id === sync.name) &&
          filesOf(sync.info).some(({ text }) => isDeclaredIn(text)),
      );
      if (elsewhere) {
        throw new Problem(
          `Komodo would make the app again, because its config in "${elsewhere.name}" has it too. Remove it there first.`,
          409,
        );
      }
      const known = sources.flatMap(filesInGit);
      const files = new Set([
        ...known
          .filter(({ text }) => isDeclaredIn(text))
          .map((one) => one.file),
        // Komodo may not have seen the commit that added it.
        ...(await plannedFiles(machineId, name)),
      ]);
      const texts = await Promise.all([...files].map(read));
      const waiting = [
        ...texts,
        ...known.filter(({ file }) => !files.has(file)),
      ].flatMap((one) => (one ? waitingFor(one.text, name) : []));
      if (waiting.length > 0) {
        throw new Problem(
          `${waiting.join(", ")} ${waiting.length === 1 ? "starts" : "start"} only after this app. Take ${name} out of "after" in the config first.`,
          409,
        );
      }
      for (const one of texts) {
        if (!one || !isDeclaredIn(one.text)) continue;
        const { file, text, version } = one;
        const next = cutDeclaration(text, name);
        if (next === undefined) {
          throw new Problem(
            `SnakeDen can't take the app out of ${file.replace(/^[^:]*:/, "")} without changing something else in it. Remove its entry there by hand and try again.`,
            409,
          );
        }
        // Nothing is left but remarks about the app.
        const isEmpty = next
          .split("\n")
          .every((line) => /^\s*(#.*)?$/.test(line));
        changes.push(
          isEmpty
            ? { file, seen: version }
            : { file, seen: version, text: next },
        );
      }
      return changes;
    },

    takeDown(appId) {
      return changing(async () => {
        const { machineId, name } = komodoNameOf(appId);
        const stack = await findStack(name);
        if (!stack) return;
        const server = await reach(machineId);
        if (stack.config?.server_id !== server.id) return;
        await finish(client, () =>
          client.execute("DestroyStack", { stack: name, services: [] }),
        );
        const left = await partsOf(server, stack);
        if (left.length > 0) {
          throw new Problem(
            `${readableName(name)} is still there: ${left.map(nameIn).join(", ")}. Something else may have started it again. Try again.`,
            409,
          );
        }
      });
    },

    forget(appId) {
      return changing(async () => {
        const { machineId, name } = komodoNameOf(appId);
        const stack = await findStack(name);
        if (!stack) return;
        const server = await reach(machineId);
        if (stack.config?.server_id !== server.id) return;
        const parts = await partsOf(server, stack);
        if (parts.some(({ State }) => State?.Running)) {
          throw new Problem(
            `${readableName(name)} runs again. Something else may have started it. Try again.`,
            409,
          );
        }
        try {
          await client.write("DeleteStack", { id: name });
        } catch (error) {
          if (!isLost(error) || (await findStack(name))) throw error;
        }
        await refreshSyncs().catch(() => {
          // The next look at the config does the same.
        });
      });
    },

    async foldersOf(appId) {
      const [machineId = ""] = appId.split("/", 1);
      const server = await reach(machineId);
      const isOwn = await partsFilter(appId);
      const parts = (await inspectTogether(server)).filter(isOwn);
      const folders: string[] = [];
      const managed: string[] = [];
      for (const { Type, Source, Name, RW } of parts.flatMap(
        ({ Mounts = [] }) => Mounts,
      )) {
        if (RW === false) continue;
        if (Type === "bind" && Source) folders.push(Source);
        if (Type !== "volume" || !Name) continue;
        const folder = await folderBehind(server.id, Name);
        if (folder) folders.push(folder);
        else managed.push(Name);
      }
      if (parts.length === 0) {
        const last = await lastPlaces(appId);
        folders.push(...last.folders);
        managed.push(...last.managed);
      }
      return {
        folders: [...new Set(folders)].sort(),
        managed: [...new Set(managed)].sort(),
      };
    },

    async usersOf(machineId, path, exceptAppId) {
      const server = await reach(machineId);
      return usersOf(
        server,
        path,
        exceptAppId ? await partsFilter(exceptAppId) : undefined,
      );
    },

    async stopCopy(machineId, id, path) {
      try {
        return await jobs.stopCopy(await reach(machineId), id, path);
      } catch (error) {
        throw requestProblem(error);
      }
    },

    async fetchImages(machineId, images) {
      const server = await reach(machineId);
      const missing = await missingImages(server, images);
      if (missing.length === 0) return;
      // Komodo can only download the images of an app, so this makes one that never starts.
      const name = nameOf(machineId, `images\n${missing.join("\n")}`);
      if (await findStack(name)) await removeHelper(client, name);
      const services = Object.fromEntries(
        missing.map((image, i) => [`image-${i}`, { image }]),
      );
      const file = JSON.stringify({ services }).replaceAll("$", "$$$$");
      await createHelper(client, server.id, name, file);
      try {
        await finish(client, () =>
          client.execute("PullStack", { stack: name }),
        );
      } finally {
        await removeHelper(client, name).catch(() => {
          // The next start of the den takes it away.
        });
      }
      const [still] = await missingImages(server, missing);
      if (still) {
        throw new Problem(`${server.machine.name} couldn't download ${still}.`);
      }
    },

    async runFolderJob(machineId, id, job) {
      try {
        return await jobs.run(await reach(machineId), id, job);
      } catch (error) {
        throw requestProblem(error);
      }
    },
  };

  /** Where an install of this name would write today, for one whose commit Komodo hasn't seen. */
  async function plannedFiles(
    machineId: string,
    name: string,
  ): Promise<string[]> {
    try {
      const { layout, sync } = needPlace(await look(machineId));
      const place = placeDeclaration(sync, layout, name)!;
      const paths = "file" in place ? [place.file] : place.shared;
      return paths.map((path) => gitFile(repoName, layout.branch, path));
    } catch (error) {
      if (error instanceof Problem) return [];
      throw error;
    }
  }

  /** The folders that each app on a machine writes to. */
  function foldersByApp(containers: Types.Container[]) {
    return containers.flatMap((one) => {
      const name = projectOf(one);
      if (!name || isHelper(name)) return [];
      const folders = (one.Mounts ?? []).flatMap(({ Type, Source, RW }) =>
        Type === "bind" && RW !== false && Source ? [Source] : [],
      );
      return [{ name, folders }];
    });
  }
}

const markOf = (mark: string) => `SnakeDen ${mark}`;
const isMarked = ({ description }: Types.Variable, mark: string) =>
  mark !== "" && description === markOf(mark);

/**
 * Compose gets the value between single quotes, and Komodo hides it in what it shows only when it comes
 * out of there unchanged.
 */
const isStorable = (value: string) =>
  !/['$\\\p{Cc}]| #/u.test(value) &&
  value.trim() === value &&
  value.length <= 10_000;

/** What a config source has read, with paths from the start of the repository. */
function filesOf(
  info: Types.ResourceSyncInfo | undefined,
): { path: string; text: string }[] {
  return (info?.remote_contents ?? []).map(
    ({ resource_path = "", path, contents }) => ({
      path: join(resource_path, path).replace(/^\.\//, ""),
      text: contents,
    }),
  );
}

/** What the parts of an app write to, as its Compose file says it. */
export function placesInConfig(config: string | undefined) {
  type Volume = { type?: string; source?: string; read_only?: boolean };
  type Config = {
    services?: Record<string, { volumes?: (Volume | string)[] } | null>;
    volumes?: Record<string, { name?: string } | null>;
  } | null;
  if (!config) return undefined;
  let file: Config;
  try {
    file = Bun.YAML.parse(config) as Config;
  } catch {
    return undefined;
  }
  const read = (volume: Volume | string): Volume => {
    if (typeof volume !== "string") return volume;
    const [source = "", target, options = ""] = volume.split(":");
    // Only Komodo's own copy of the file has the whole path of these.
    const isOpen = target === undefined || /^[.~]|\$/.test(source);
    return {
      type: isOpen ? "" : source.startsWith("/") ? "bind" : "volume",
      source,
      read_only: options.split(",").includes("ro"),
    };
  };
  const volumes = Object.values(file?.services ?? {})
    .flatMap((service) => service?.volumes ?? [])
    .map(read)
    .filter(({ read_only }) => !read_only);
  const sourcesOf = (kind: string) =>
    volumes.flatMap(({ type, source }) =>
      type === kind && source ? [source] : [],
    );
  return {
    folders: sourcesOf("bind"),
    managed: sourcesOf("volume").map(
      (name) => file?.volumes?.[name]?.name ?? name,
    ),
  };
}
