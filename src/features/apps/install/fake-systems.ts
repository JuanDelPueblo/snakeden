import type { Database } from "bun:sqlite";
import { contentId } from "../../../core/content-id.ts";
import { type Den, startDen } from "../../../core/den.ts";
import {
  type AppData,
  type AppsDriver,
  type DataDriver,
  type FolderFacts,
  gitFile,
  Problem,
  type ProposedUpdate,
  type Report,
  type UpdatesDriver,
} from "../../../core/drivers.ts";
import type { Api } from "../../../core/http.ts";
import { MachineList } from "../../../core/machine-list.ts";
import { openTestDatabase } from "../../../core/test-database.ts";
import type { App, Install, Operation } from "../../../core/types.ts";
import { configApi } from "../../config/api.ts";
import { appsApi } from "../api.ts";
import { settingsApi, type SettingsFile } from "../settings-api.ts";
import { installApi } from "./api.ts";
import type { Context } from "./context.ts";
import { imagesIn } from "./images.ts";
import { servicesIn } from "./own-compose.ts";
import { Records } from "./records.ts";
import type {
  AnswerMistake,
  CatalogEntry,
  InstallForm,
  InstallPlan,
  Removal,
} from "./shared.ts";

/** What goes wrong at one call. "hang" stands for a den that ends there, before or after the effect. */
export type Fault = "refuse" | "lose the answer" | "hang" | "hang after";
export const faults: Fault[] = [
  "refuse",
  "lose the answer",
  "hang",
  "hang after",
];

export const file = (path: string) => gitFile("me/homelab", "main", path);
const machine = { id: "home", name: "Home server" };

type Dataset = AppData & {
  mark: string;
  content: string;
  copies: Map<string, string>;
  opened: Set<string>;
};
type FakeApp = { images: Record<string, string>; isDown: boolean };

/** Pretend systems that keep what they have while one den after another works with them. */
export class Systems {
  files = new Map<string, string>();
  commits: string[] = ["commit-0"];
  secrets = new Map<string, { value: string; mark: string }>();
  datasets = new Map<string, Dataset>();
  folders = new Map<string, { mark: string; content: string }>();
  apps = new Map<string, FakeApp>();
  updates = new Map<string, ProposedUpdate>();
  notes: string[] = [];
  /** Every call that changes or reads something, by name. */
  calls: string[] = [];
  /** Things that must never happen. */
  crimes: string[] = [];
  managed: string[] = [];
  usedBytes = 1000;
  freeBytes = 1e12;
  otherUsers: string[] = [];
  /** A file with passwords that can't be deleted with an app. */
  leftover?: string;
  /** The apps that nobody may take down. */
  needed = new Set<string>();
  /** The folder in Git with the folders of new apps, with a slash at its end. */
  parent = "";
  siteNotes: string[] = [];
  /** The storage system lets the den take copies. */
  canCopy = true;
  /** The storage system never answers, so it knows nothing about the rights either. */
  isStorageAway = false;
  /** The machine is off. Its apps are still known. */
  isOffline = false;
  /** The copy is complete, and the job ended before it was in place. */
  isHalfSwapped = false;
  /** Other changes in Git that the app doesn't run. */
  undeployed?: { id: string; images?: Record<string, string> };
  /** A problem that a call always has, by its name. */
  broken = new Map<string, Problem>();

  private readonly jobs = new Map<string, FolderFacts>();
  private countdown = 0;
  private fault?: Fault;
  hasFailed = false;
  private hung = Promise.withResolvers<void>();
  private reports = new Set<() => void>();

  constructor(
    readonly options: { storage?: boolean; installs?: boolean } = {},
  ) {}

  /** The call with this number goes wrong. */
  arm(count: number, fault: Fault) {
    this.countdown = count;
    this.fault = fault;
    this.hasFailed = false;
    this.hung = Promise.withResolvers();
  }
  disarm() {
    this.countdown = 0;
    this.hung = Promise.withResolvers();
  }
  get end(): Promise<void> {
    return this.hung.promise;
  }

  private async call<T>(name: string, effect: () => T): Promise<T> {
    await Promise.resolve();
    this.calls.push(name);
    const problem = this.broken.get(name);
    if (problem) throw problem;
    this.countdown -= 1;
    if (this.countdown !== 0) return effect();
    this.hasFailed = true;
    if (this.fault === "refuse") throw new Problem(`${name} was refused.`);
    if (this.fault === "hang") return this.hang();
    const result = effect();
    if (this.fault === "hang after") return this.hang();
    void result;
    throw new Problem(`The answer to ${name} got lost.`, 504);
  }
  private hang(): Promise<never> {
    this.hung.resolve();
    return new Promise(() => {});
  }

  readonly changed = () => {
    for (const report of this.reports) report();
  };

  filesOf = (id: string) =>
    [...this.files.keys()].filter((name) =>
      name.startsWith(file(`${id.slice(id.indexOf("/") + 1)}/`)),
    );
  composeOf = (id: string) =>
    this.files.get(file(`${id.slice(id.indexOf("/") + 1)}/compose.yaml`));
  private pathsOf = (id: string) =>
    servicesIn(this.composeOf(id) ?? "").flatMap(([, { volumes }]) =>
      (Array.isArray(volumes) ? volumes : []).map(
        (one) => String(one).split(":")[0]!,
      ),
    );
  usersOf = (path: string) => [
    ...[...this.apps]
      .filter(
        ([id, { isDown }]) =>
          !isDown &&
          this.pathsOf(id).some((one) => `${one}/`.startsWith(`${path}/`)),
      )
      .map(([id]) => id),
    ...this.otherUsers,
  ];

  /** Starts an app from what Git has, as the real system does. It writes into its data. */
  start(id: string) {
    const compose = this.composeOf(id);
    if (!compose) throw new Problem("Git doesn't have the files.");
    const images = imagesIn([compose]);
    this.apps.set(id, { images, isDown: false });
    for (const data of [...this.datasets.values()]) {
      if (this.pathsOf(id).some((one) => one.startsWith(`${data.path}/`))) {
        data.content += `+${Object.values(images)[0]}`;
      }
    }
    this.changed();
  }

  connect(): { apps: AppsDriver; git: UpdatesDriver; storage: DataDriver } {
    return {
      apps: this.appsDriver(),
      git: this.git(),
      storage: this.storage(),
    };
  }

  private listApps(): App[] {
    return [...this.apps].map(([id, { images, isDown }]) => ({
      id,
      machineId: machine.id,
      name: id.slice(id.indexOf("/") + 1),
      state: this.isOffline ? "unknown" : isDown ? "stopped" : "running",
      // Without containers, the real system names what the next start would bring.
      services: Object.entries(
        isDown ? imagesIn([this.composeOf(id) ?? ""]) : images,
      ).map(([name, image]) => ({
        name,
        image,
        state: isDown ? ("stopped" as const) : ("running" as const),
      })),
      ...(isDown && { startInstalls: true as const }),
      links: [],
      updateAvailable: true,
      actions: isDown ? ["start"] : ["stop", "restart", "update"],
    }));
  }

  private appsDriver(): AppsDriver {
    const { secrets } = this;
    const installs: AppsDriver["installs"] = {
      site: () =>
        this.call("site", () => ({
          takenNames: [],
          composeFile: (name) => file(`${this.parent}${name}/compose.yaml`),
          notes: this.siteNotes,
          address: {
            domain: "example.com",
            networks: ["web"],
            labels: (name, host) => ({
              [`traefik.http.routers.${name}.rule`]: `Host(\`${host}\`)`,
            }),
          },
          dataFolder: "/srv/apps",
        })),
      plan: ({ composeFile, secrets: names }) =>
        this.call("plan", () => [
          {
            file: composeFile.replace(/[^/]*$/, "app.toml"),
            text: JSON.stringify(names),
          },
        ]),
      secretProblem: (value) =>
        value.includes("$") ? "Leave out $." : undefined,
      findSecrets: (names, mark) =>
        this.call(
          "findSecrets",
          () =>
            new Map(
              names.flatMap((name) => {
                const found = secrets.get(name);
                return found ? [[name, found.mark === mark] as const] : [];
              }),
            ),
        ),
      addSecrets: (values, mark) =>
        this.call("addSecrets", () => {
          for (const [name, value] of Object.entries(values)) {
            if (secrets.has(name)) throw new Problem(`${name} exists.`, 409);
            secrets.set(name, { value, mark });
          }
        }),
      removeSecrets: (names, mark) =>
        this.call("removeSecrets", () => {
          for (const name of names) {
            if (secrets.get(name)?.mark === mark) secrets.delete(name);
          }
        }),
      add: ({ name }, has, progress) =>
        this.call("add", () => {}).then(async () => {
          progress.step("Starting the app");
          const id = `${machine.id}/${name}`;
          if (!(await has(this.commits.at(-1)!))) {
            throw new Problem("Its files aren't there yet.");
          }
          const names = Object.values(
            JSON.parse(this.files.get(file(`${name}/app.toml`)) ?? "{}"),
          ) as string[];
          const missing = names.find((one) => !secrets.has(one));
          if (missing) throw new Problem(`${missing} isn't there.`);
          await this.call("start", () => this.start(id));
          progress.step("Checking its health");
        }),
      planRemoval: (id, read, composeFile) =>
        this.call("planRemoval", () => {}).then(async () => {
          const folder = composeFile?.replace(/[^/]*$/, "");
          const files = folder
            ? [...this.files.keys()].filter((name) => name.startsWith(folder))
            : this.filesOf(id);
          const found = await Promise.all(files.map(read));
          return found.flatMap((one) =>
            one ? [{ file: one.file, seen: one.version }] : [],
          );
        }),
      takeDown: (id) =>
        this.call("takeDown", () => {
          const app = this.apps.get(id);
          if (app) app.isDown = true;
          this.changed();
        }),
      forget: (id) =>
        this.call("forget", () => {
          if (this.filesOf(id).length > 0) this.crimes.push("forgot too early");
          // Once it's forgotten, nobody knows about the file anymore.
          const isKnown = this.apps.delete(id);
          this.changed();
          return isKnown ? this.leftover : undefined;
        }),
      foldersOf: (id) =>
        this.call("foldersOf", () => ({
          folders: [...new Set(this.pathsOf(id))],
          managed: this.managed,
        })),
      usersOf: (_, path) => this.call("usersOf", () => this.usersOf(path)),
      fetchImages: () => this.call("fetchImages", () => {}),
      stopCopy: (_, id) =>
        this.call("stopCopy", () => {
          if (this.isHalfSwapped) {
            throw new Problem("Its data is only half back. Go on.", 409);
          }
          return this.jobs.has(id) ? "replaced" : "untouched";
        }),
      runFolderJob: (_, id, job) =>
        this.call(job.kind, () => {
          const known = this.jobs.get(id);
          if (known) return known;
          const { path } = job;
          const data = [...this.datasets.values()].find(
            (one) => one.path === path,
          );
          const folder = data ?? this.folders.get(path);
          if (job.kind === "make") {
            if (folder && folder.mark !== job.mark) {
              throw new Problem("Something else is there.", 409);
            }
            if (!folder)
              this.folders.set(path, { mark: job.mark, content: "" });
          } else if (job.kind === "measure") {
            if (!folder) throw new Problem("It isn't there.", 404);
          } else {
            if (this.usersOf(path).length > 0) {
              throw new Problem("Something uses it.", 409);
            }
            if (job.kind === "delete") {
              if (data) this.crimes.push("deleted a dataset as a folder");
              if (folder && folder.mark !== job.mark) {
                throw new Problem("It has another mark.", 409);
              }
              this.folders.delete(path);
            } else {
              const [, name = ""] = job.from.split("#");
              if (!data?.opened.has(name)) throw new Problem("Not open.");
              this.notes.push("copied back");
              data.content = data.copies.get(name)!;
            }
          }
          const facts = this.facts();
          this.jobs.set(id, facts);
          return facts;
        }),
    };
    return {
      id: "fake-apps",
      name: "Apps",
      ...(this.options.installs !== false && { installs }),
      run: (report, signal) =>
        this.follow(report, signal, () => ({
          machines: [{ id: machine.id, online: true, capabilities: ["apps"] }],
          apps: this.listApps(),
          appFiles: [...this.apps.keys()].map((appId) => ({
            appId,
            files: this.filesOf(appId).filter((one) => one.endsWith(".yaml")),
            runs: this.commits.at(-1),
            ...(this.needed.has(appId) && { needed: true as const }),
            ...(this.undeployed && {
              undeployed: {
                files: [],
                contents: { x: "y" },
                ...this.undeployed,
              },
            }),
          })),
          configSources: [
            {
              id: "sync",
              name: "Config",
              changes: [{ id: "a", kind: "change", title: "A" }],
            },
          ],
        })),
      changeApp: async (id, action, _progress, version) => {
        await version?.accept("commit-0");
        await this.call(action, () => this.start(id));
        version?.arrived();
      },
      checkFiles: async () => {},
      async *appLogs() {},
      runAutomation: async () => {},
      checkConfig: async () => {},
      applyConfig: () => this.call("applyConfig", () => {}),
    };
  }

  private facts = (): FolderFacts => ({
    usedBytes: this.usedBytes,
    freeBytes: this.freeBytes,
  });

  private async follow(
    report: Report,
    signal: AbortSignal,
    read: () => Parameters<Report>[0],
  ) {
    const send = () =>
      report({ connection: { state: "connected" }, ...read() });
    send();
    this.reports.add(send);
    await new Promise((resolve) => signal.addEventListener("abort", resolve));
    this.reports.delete(send);
  }

  private git(): UpdatesDriver {
    const { files, updates } = this;
    const read = (name: string) => {
      const text = files.get(name);
      return text === undefined
        ? undefined
        : { file: name, version: contentId(text), text };
    };
    const put = (changes: { file: string; text?: string }[]) => {
      for (const { file: name, text } of changes) {
        if (text === undefined) files.delete(name);
        else files.set(name, text);
      }
      this.commits.push(`commit-${this.commits.length}`);
    };
    return {
      id: "fake-git",
      name: "Git",
      run: (report, signal) =>
        this.follow(report, signal, () => ({ updates: [...updates.values()] })),
      acceptUpdate: ({ id }) =>
        this.call("acceptUpdate", () => {
          const update = updates.get(id)!;
          if (update.accepted) return;
          const [name] = update.files as [string];
          let text = files.get(name)!;
          const now = imagesIn([text]);
          for (const [service, image] of Object.entries(update.images)) {
            text = text.replace(now[service]!, image);
          }
          put([{ file: name, text }]);
          updates.set(id, { ...update, accepted: true });
          this.changed();
        }),
      updateArrived: (id) => {
        updates.delete(id);
        this.changed();
      },
      updateNotes: () => undefined,
      readFiles: (names) =>
        this.call("readFiles", () => names.map((name) => read(name)!)),
      saveSettings: (change) =>
        this.call("saveSettings", () => {
          put(change.files);
          return "settings";
        }),
      findSettings: async () => "exact",
      checkSettings: async () => {},
      readFile: (name) => this.call("readFile", () => read(name)),
      commit: (changes) =>
        this.call("commit", () => {
          if (changes.length === 0) throw new Problem("Nothing to save.", 409);
          if (
            changes.every(({ file: name, text }) => files.get(name) === text)
          ) {
            return this.commits.at(-1)!;
          }
          for (const { file: name, seen } of changes) {
            if (read(name)?.version !== seen) {
              throw new Problem(`${name} has changed.`, 409);
            }
          }
          put(changes);
          return this.commits.at(-1)!;
        }),
      hasCommit: (own, commit) =>
        this.call(
          "hasCommit",
          () => this.commits.indexOf(commit) >= this.commits.indexOf(own),
        ),
      withdraw: (_, images) =>
        this.call("withdraw", () => {
          for (const [id, update] of updates) {
            const isSame = Object.entries(images).some(
              ([service, image]) => update.images[service] === image,
            );
            if (update.accepted && isSame) updates.delete(id);
          }
          this.changed();
        }),
    };
  }

  private storage(): DataDriver {
    const { datasets } = this;
    const need = ({ id, stamp }: AppData) => {
      const data = datasets.get(id);
      if (!data) throw new Problem("The data is gone.", 404);
      if (data.stamp !== stamp) throw new Problem("Another stamp.", 409);
      return data;
    };
    const plain = ({ id, path, stamp }: Dataset): AppData => ({
      id,
      path,
      stamp,
    });
    return {
      id: "fake-storage",
      name: "Storage",
      dataOf: machine.id,
      run: (report, signal) =>
        this.isStorageAway
          ? new Promise((resolve) =>
              signal.addEventListener("abort", () => resolve()),
            )
          : this.follow(report, signal, () => ({})),
      dataPlaces: () =>
        this.call("dataPlaces", () => [
          { id: "tank/apps", path: "/mnt/tank/apps", freeBytes: 1e12 },
        ]),
      makeData: (place, name, mark) =>
        this.call("makeData", () => {
          const id = `${place}/${name}`;
          const known = datasets.get(id);
          if (known && known.mark !== mark) {
            throw new Problem("Other data is there.", 409);
          }
          const data = known ?? {
            id,
            path: `/mnt/${id}`,
            stamp: crypto.randomUUID(),
            mark,
            content: "",
            copies: new Map<string, string>(),
            opened: new Set<string>(),
          };
          datasets.set(id, data);
          return plain(data);
        }),
      findData: (name, folders) =>
        this.call("findData", () => {
          const data = datasets.get(`tank/apps/${name}`);
          return this.canCopy &&
            !this.isStorageAway &&
            data &&
            folders.some((one) => one.startsWith(`${data.path}/`))
            ? plain(data)
            : undefined;
        }),
      measureData: (data) =>
        this.call("measureData", () =>
          datasets.has(data.id) ? (need(data), this.facts()) : undefined,
        ),
      deleteData: (data, mark) =>
        this.call("deleteData", () => {
          if (!datasets.has(data.id)) return;
          const found = need(data);
          if (found.mark !== mark) throw new Problem("Another mark.", 409);
          if (found.opened.size > 0) throw new Problem("A copy is open.", 409);
          if (this.usersOf(found.path).length > 0) {
            this.crimes.push("deleted data in use");
          }
          datasets.delete(data.id);
        }),
      takeSnapshot: (data, name) =>
        this.call("takeSnapshot", () => {
          const { copies, content } = need(data);
          if (!copies.has(name)) copies.set(name, content);
        }),
      hasSnapshot: (data, name) =>
        this.call("hasSnapshot", () => need(data).copies.has(name)),
      openSnapshot: (data, name) =>
        this.call("openSnapshot", () => {
          const found = need(data);
          if (!found.copies.has(name)) throw new Problem("No such copy.");
          found.opened.add(name);
          return `${found.path}#${name}`;
        }),
      closeSnapshot: (data, name) =>
        this.call("closeSnapshot", () => void need(data).opened.delete(name)),
      deleteSnapshot: (data, name) =>
        this.call("deleteSnapshot", () => {
          const found = need(data);
          if (found.opened.has(name)) throw new Problem("It is open.", 409);
          found.copies.delete(name);
        }),
    };
  }

  /** Lets the bot propose a new image for one service. */
  propose(appId: string, service: string, image: string, id = "me/homelab#1") {
    const name = appId.slice(appId.indexOf("/") + 1);
    const from = imagesIn([this.composeOf(appId)!])[service]!;
    this.updates.set(id, {
      id,
      commit: `head of ${id}`,
      url: "https://git.example.com",
      changes: [{ service, from, to: image }],
      major: false,
      hasNotes: false,
      files: [file(`${name}/compose.yaml`)],
      images: { [service]: image },
    });
    this.changed();
  }
}

type Answers = {
  "/api/install/catalog": { templates: CatalogEntry[] };
  "/api/install/site": InstallForm;
  "/api/apps/removal": Removal;
  "/api/apps/settings": { files: SettingsFile[] };
};
/** Each test knows whether it gets the answer, the `problem` or the `mistakes`. */
type Reply<Answer> = Answer & {
  problem?: string;
  code?: number;
  mistakes: AnswerMistake[];
};

export type Session = {
  den: Den;
  machines: MachineList;
  context: Context;
  stop: () => void;
  get: <Path extends keyof Answers>(
    path: Path,
    query: Record<string, string>,
  ) => Promise<Reply<Answers[Path]>>;
  plan: (request: object) => Promise<Reply<InstallPlan>>;
  post: (path: keyof Api, body: object) => Promise<Reply<Operation>>;
  /** The operation after its end, without a status when the den ended first. */
  run: (path: keyof Api, body: object) => Promise<Reply<Operation>>;
  install: (id: string) => Install | undefined;
  app: (id: string) => App | undefined;
};

/** A den on these systems. Another one with the same database is the same den after a restart. */
export function startSession(
  systems: Systems,
  database: Database = openTestDatabase(),
): Session {
  const stopping = new AbortController();
  const { apps, git, storage } = systems.connect();
  const machines = new MachineList([
    { ...machine, system: "debian", komodoServer: "home" },
  ]);
  const den = startDen(
    {
      machines,
      drivers: [
        apps,
        git,
        ...(systems.options.storage === false ? [] : [storage]),
      ],
      database,
    },
    stopping.signal,
  );
  const records = new Records(database, den.state);
  records.follow(stopping.signal);
  const context: Context = {
    den,
    records,
    ask: async () => 200,
    patience: { forMs: 20, everyMs: 5 },
  };
  const routes: Api = {
    ...appsApi(den, context),
    ...settingsApi(den),
    ...configApi(den),
    ...installApi(context),
  };
  const answer = async <T>(response: Promise<Response>): Promise<T> => {
    try {
      const settled = await response;
      return (settled.status === 204 ? {} : await settled.json()) as T;
    } catch (error) {
      if (error instanceof Problem) {
        return { problem: error.message, code: error.status } as T;
      }
      throw error;
    }
  };
  const get: Session["get"] = (path, query) => {
    const request = new Request(
      `http://den?${new URLSearchParams(query).toString()}`,
    );
    return answer(
      (async () => routes[path]!.GET!(request, undefined as never))(),
    );
  };
  const send = <T>(path: keyof Api, body: object) => {
    const request = new Request("http://den", {
      method: "POST",
      body: JSON.stringify(body),
    });
    return answer<T>(
      (async () => routes[path]!.POST!(request, undefined as never))(),
    );
  };
  const post: Session["post"] = send;
  return {
    den,
    machines,
    context,
    stop: () => stopping.abort(),
    get,
    post,
    plan: (request) => send("/api/install/plan", request),
    async run(path, body) {
      const work = async () => {
        const started = await post(path, body);
        if (!started.steps) return started;
        for (;;) {
          const now = den.state
            .read()
            .operations.find(({ id }) => id === started.id);
          if (now && now.status !== "running") return { ...now, mistakes: [] };
          await Bun.sleep(0);
        }
      };
      const ended = {} as Reply<Operation>;
      return Promise.race([work(), systems.end.then(() => ended)]);
    },
    install: (id) => den.state.read().installs.find((one) => one.id === id),
    app: (id) => den.state.read().apps.find((one) => one.id === id),
  };
}

/** Every text in the tables, to look for what must not be in there. */
export function dump(database: Database): string {
  return ["operations", "app_records", "app_undo", "blocked_versions"]
    .map((table) =>
      JSON.stringify(database.query(`SELECT * FROM ${table}`).all()),
    )
    .join("\n");
}
