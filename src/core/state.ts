import {
  type AppFiles,
  type AppInstalls,
  type AppsDriver,
  type DataDriver,
  type Driver,
  type DriverUpdate,
  Problem,
  type ProposedUpdate,
  type UpdatesDriver,
  type VmsDriver,
} from "./drivers.ts";
import type {
  App,
  Connection,
  AppUndo,
  DenState,
  Install,
  Machine,
  NotificationCount,
  Profile,
  Operation,
  OtherChanges,
  Pool,
} from "./types.ts";

type ListedMachine = Pick<
  Machine,
  "id" | "name" | "joined" | "canGetHelper" | "canGetApps"
>;

const ownedKeys = [
  "apps",
  "bookmarks",
  "vms",
  "pools",
  "alerts",
  "automations",
  "configSources",
] as const;

/** Which kind of driver reports the entries of a key, and so can change them. */
type Owners = {
  apps: AppsDriver;
  automations: AppsDriver;
  configSources: AppsDriver;
  vms: VmsDriver;
};
/** What a driver of that kind can do. */
const abilities = {
  apps: "changeApp",
  automations: "runAutomation",
  configSources: "applyConfig",
  vms: "changeVm",
} satisfies { [K in keyof Owners]: keyof Owners[K] };

type Source = {
  driver: Driver;
  connection: Connection;
  known: Omit<DriverUpdate, "connection">;
};

/** What the den itself knows about its apps, next to what the drivers say. */
export type AppRecords = {
  installs: Install[];
  /** By the id of the app. */
  undo: Map<string, AppUndo>;
  /** The images that nothing may install again, by the id of the app and then by service. */
  blocked: Map<string, { service: string; image: string }[]>;
  /** How much the data of an app took when it was last measured. A storage system knows it better. */
  dataBytes: Map<string, number>;
  /** Why an app must not start or change now, by its id, because its files are being put back or removed. */
  held: Map<string, string>;
  /** The apps that are on their way back to an older version, also when that stopped in the middle. */
  goingBack: Set<string>;
  /** What nobody has done yet after an install, by the id of the app. */
  firstSteps: Map<string, Pick<App, "firstStep" | "firstStepIsImportant">>;
};

/** Receives a `Partial<DenState>` as JSON. */
export type Listener = (json: string) => void;

const burstMs = 100;
const stillConnecting =
  "SnakeDen has just started and is still connecting. Try again in a moment.";

/** What every browser shows: the reports of all drivers, joined. */
export class LiveState {
  private readonly sources = new Map<string, Source>();
  private readonly listeners = new Set<Listener>();
  private readonly current: DenState;
  /** The files behind each app, and the apps that use each file. */
  private appFiles = new Map<string, AppFiles>();
  private fileOwners = new Map<string, Set<string>>();
  /** The JSON of each key as the browsers have it. */
  private readonly sent = new Map<keyof DenState, string>();
  private readonly touched = new Set<keyof DenState>();
  private timer: Timer | undefined;
  private records: AppRecords = {
    installs: [],
    undo: new Map(),
    blocked: new Map(),
    dataBytes: new Map(),
    held: new Map(),
    goingBack: new Set(),
    firstSteps: new Map(),
  };
  /** The images that the den itself saw in Git, and the commit that the app ran then. */
  private readonly seenInGit = new Map<
    string,
    { images: Record<string, string>; runs?: string }
  >();

  constructor(
    /** The list may change later. `machinesChanged` then has to be called. */
    private readonly machines: readonly ListedMachine[],
    drivers: Driver[],
  ) {
    for (const driver of drivers) this.addSource(driver);
    this.current = {
      connections: this.joinConnections(),
      machines: this.joinMachines(),
      apps: [],
      installs: [],
      bookmarks: [],
      vms: [],
      pools: [],
      alerts: [],
      automations: [],
      configSources: [],
      operations: [],
      notifications: { unread: 0, revision: 0 },
      profile: {},
    };
    for (const key of Object.keys(this.current) as (keyof DenState)[]) {
      this.sent.set(key, JSON.stringify(this.current[key]));
    }
  }

  machinesChanged(): void {
    this.set("machines", this.joinMachines());
  }

  addDriver(driver: Driver): void {
    this.addSource(driver);
    this.set("connections", this.joinConnections());
  }

  /** Everything that only this driver knew disappears. */
  removeDriver(driverId: string): void {
    if (!this.sources.delete(driverId)) return;
    this.sortFiles();
    this.set("connections", this.joinConnections());
    this.set("machines", this.joinMachines());
    for (const key of ownedKeys) this.set(key, this.joinEntries(key));
  }

  private addSource(driver: Driver): void {
    if (this.sources.has(driver.id)) {
      throw new Error(`Two drivers have the id ${driver.id}.`);
    }
    this.sources.set(driver.id, {
      driver,
      connection: { id: driver.id, name: driver.name, state: "connecting" },
      known: {},
    });
  }

  report(driverId: string, update: DriverUpdate): void {
    const source = this.sources.get(driverId);
    if (!source) throw new Error(`Unknown driver ${driverId}.`);

    const { connection, ...entries } = update;
    if (connection) {
      const { answeredAt } = source.connection;
      source.connection = {
        id: driverId,
        name: source.driver.name,
        answeredAt,
        ...connection,
      };
    }
    if (source.connection.state === "connected") {
      source.connection.answeredAt = new Date().toISOString();
    }
    this.set("connections", this.joinConnections());

    for (const [key, value] of Object.entries(entries)) {
      if (value !== undefined) Object.assign(source.known, { [key]: value });
    }
    if (entries.appFiles) this.sortFiles();
    // The connection also decides whose word counts on whether a machine is online.
    if (connection || entries.machines) {
      this.set("machines", this.joinMachines());
    }
    for (const key of ownedKeys) {
      if (entries[key]) this.set(key, this.joinEntries(key));
    }
    // Pools fill in how much space an app uses, and apps decide which of those links are real.
    const addsToApps = entries.pools || entries.updates || entries.appFiles;
    if (addsToApps && !entries.apps) {
      this.set("apps", this.joinEntries("apps"));
    }
    if (entries.apps && !entries.pools) {
      this.set("pools", this.joinEntries("pools"));
    }
  }

  setOperations(operations: Operation[]): void {
    this.set("operations", operations);
  }

  setNotifications(notifications: NotificationCount): void {
    this.set("notifications", notifications);
  }

  setRecords(records: AppRecords): void {
    this.records = records;
    this.set("installs", records.installs);
    this.set("apps", this.joinEntries("apps"));
  }

  setProfile(profile: Profile): void {
    this.set("profile", profile);
  }

  /**
   * Finds an entry together with the driver that reported it. After a restart, browsers still show
   * what they knew, so this throws a `Problem` while a system that may have the entry hasn't answered.
   */
  find<K extends keyof Owners>(
    key: K,
    id: string,
  ): { entry: DenState[K][number]; driver: Owners[K] } | undefined {
    for (const { driver, known } of this.sources.values()) {
      if (known[key]?.some((entry) => entry.id === id)) {
        const entry = (this.current[key] as { id: string }[]).find(
          (candidate) => candidate.id === id,
        );
        return {
          entry: entry as DenState[K][number],
          // Only a driver of this kind reports such entries.
          driver: driver as Owners[K],
        };
      }
    }
    for (const { driver, connection } of this.sources.values()) {
      if (abilities[key] in driver && !connection.answeredAt) {
        throw new Problem(connection.problem ?? stillConnecting, 503);
      }
    }
    return undefined;
  }

  /** Finds a version that waits for an app, as `App.updates` shows it. */
  findUpdate(
    app: App,
    id: string,
  ):
    | { update: ProposedUpdate; driver: UpdatesDriver; undeployed?: string }
    | undefined {
    for (const { driver, known, connection } of this.sources.values()) {
      const update = this.updatesFor(app, known).find((one) => one.id === id);
      // Only a driver of this kind reports updates.
      if (update) {
        return {
          update,
          driver: driver as UpdatesDriver,
          undeployed: this.appFiles.get(app.id)?.undeployed?.id,
        };
      }
      if ("acceptUpdate" in driver && !connection.answeredAt) {
        throw new Problem(connection.problem ?? stillConnecting, 503);
      }
    }
    return undefined;
  }

  /** The files in Git behind an app, if they can be changed. `others` are apps that use a file too. */
  findFiles(app: App):
    | {
        files: { file: string; others: string[] }[];
        driver: UpdatesDriver;
        undeployed?: string;
      }
    | undefined {
    const own = this.appFiles.get(app.id);
    const source = this.sources.values().find(savesFiles);
    if (!own || own.locked || !source) return undefined;
    const othersOf = (file: string) => {
      const ids = this.fileOwners.get(file) ?? new Set();
      const names = this.current.apps
        .filter(({ id }) => id !== app.id && ids.has(id))
        .map(({ name }) => name);
      // It can be on a machine that the den doesn't show.
      return names.length === 0 && ids.size > 1 ? ["Another app"] : names;
    };
    return {
      files: own.files.map((file) => ({ file, others: othersOf(file) })),
      driver: source.driver,
      undeployed: own.undeployed?.id,
    };
  }

  /** The saved settings whose app was started from another commit since then. */
  startedSettings(): { id: string; runs: string; driver: UpdatesDriver }[] {
    const sources = [...this.sources.values()];
    const apps = sources.flatMap(({ known }) => known.appFiles ?? []);
    return sources.flatMap(({ driver, known }) =>
      (known.updates ?? []).flatMap(({ id, settings, files, replaces }) =>
        apps.flatMap(({ files: own, runs }) =>
          settings &&
          runs !== undefined &&
          runs !== replaces &&
          own.some((file) => files.includes(file))
            ? [{ id, runs, driver: driver as UpdatesDriver }]
            : [],
        ),
      ),
    );
  }

  read(): Readonly<DenState> {
    return this.current;
  }

  /** Sends the whole state now and every change after it. Returns the function that stops it. */
  subscribe(listener: Listener): () => void {
    const keys = [...this.sent].map(([key, json]) => `"${key}":${json}`);
    listener(`{${keys.join(",")}}`);
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private set<K extends keyof DenState>(key: K, value: DenState[K]): void {
    this.current[key] = value;
    this.touched.add(key);
    this.timer ??= setTimeout(() => this.flush(), burstMs);
  }

  private flush(): void {
    this.timer = undefined;
    const changes: string[] = [];
    for (const key of this.touched) {
      const json = JSON.stringify(this.current[key]);
      if (json === this.sent.get(key)) continue;
      this.sent.set(key, json);
      changes.push(`"${key}":${json}`);
    }
    this.touched.clear();
    if (changes.length === 0) return;
    const message = `{${changes.join(",")}}`;
    for (const listener of this.listeners) listener(message);
  }

  private joinConnections(): Connection[] {
    return [...this.sources.values()].map(({ connection }) => connection);
  }

  private joinMachines(): Machine[] {
    // The last value wins. What a system said before it went silent must not hide a fresh one.
    const answers = ({ connection }: Source) =>
      Number(connection.state === "connected");
    const sources = [...this.sources.values()].sort(
      (a, b) => answers(a) - answers(b),
    );
    return this.machines.map(
      ({ id, name, joined, canGetHelper, canGetApps }) => {
        const machine: Machine = { id, name, online: null, capabilities: [] };
        const capabilities = new Set<Machine["capabilities"][number]>();
        const online: boolean[] = [];
        const onlineBefore: boolean[] = [];

        for (const { connection, known } of sources) {
          const part = known.machines?.find((entry) => entry.id === id);
          if (!part) continue;
          for (const [key, value] of Object.entries(part)) {
            if (value !== undefined) Object.assign(machine, { [key]: value });
          }
          for (const one of part.capabilities ?? []) capabilities.add(one);
          if (typeof part.online === "boolean") {
            const answers = connection.state === "connected";
            (answers ? online : onlineBefore).push(part.online);
          }
        }

        // A system that no longer answers can't outvote one that does.
        const votes = online.length > 0 ? online : onlineBefore;
        const isOnline = votes.length > 0 ? votes.includes(true) : null;
        // Drivers stop measuring a machine that is off, but how full it was is still worth knowing.
        const before = isOnline
          ? undefined
          : this.current?.machines.find((entry) => entry.id === id);
        return {
          ...before,
          ...machine,
          name,
          online: isOnline,
          capabilities: [...capabilities],
          joined,
          canGetHelper,
          canGetApps,
        };
      },
    );
  }

  private joinEntries<K extends (typeof ownedKeys)[number]>(
    key: K,
  ): DenState[K] {
    const appIds = new Set(
      [...this.sources.values()].flatMap(({ known }) =>
        (known.apps ?? []).map((app) => app.id),
      ),
    );
    const seen = new Set<string>();
    const joined: unknown[] = [];
    for (const { driver, known } of this.sources.values()) {
      for (const entry of known[key] ?? []) {
        // The first driver keeps an id that two of them report.
        if ("id" in entry) {
          if (seen.has(entry.id)) continue;
          seen.add(entry.id);
        }
        if (key === "apps") {
          const app = this.withRecords(
            this.withRemovable(this.withDataSize(entry as App), driver),
          );
          joined.push(this.withSettings(this.withUpdates(app)));
        } else if ("contents" in entry)
          joined.push(withRealApps(entry, appIds));
        else joined.push(entry);
      }
    }
    return joined as DenState[K];
  }

  private withRecords(app: App): App {
    const undo = this.records.undo.get(app.id);
    const dataBytes = app.dataBytes ?? this.records.dataBytes.get(app.id);
    const blocked = this.blockedInGit(app).map(({ service, image }) => ({
      service,
      version: tagOf(image),
    }));
    return {
      ...app,
      ...(blocked.length > 0 && { blocked }),
      ...(undo && { undo }),
      ...(dataBytes !== undefined && { dataBytes }),
      ...this.records.firstSteps.get(app.id),
    };
  }

  private withRemovable(app: App, driver: Driver): App {
    if (!("installs" in driver) || !driver.installs) return app;
    const git = this.findFiles(app);
    if (!git || this.isNeeded(app.id) || git.files.length === 0) return app;
    return git.files.every(({ others }) => others.length === 0)
      ? { ...app, removable: true }
      : app;
  }

  /** Whether nothing here may take this app down, whatever state it is in. */
  isNeeded(appId: string): boolean {
    return this.filesOf(appId)?.needed === true;
  }

  /** What makes apps on this machine from files in Git, or undefined when nothing does. */
  findInstaller(
    machineId: string,
  ): { installs: AppInstalls; git: UpdatesDriver } | undefined {
    const git = this.sources.values().find(savesFiles)?.driver;
    if (!git) return undefined;
    for (const { driver, known, connection } of this.sources.values()) {
      const { installs } = driver as Partial<AppsDriver>;
      if (!installs) continue;
      if (known.machines?.some(({ id }) => id === machineId)) {
        return { installs, git };
      }
      if (!connection.answeredAt) {
        throw new Problem(connection.problem ?? stillConnecting, 503);
      }
    }
    return undefined;
  }

  /** The storage system that keeps the data of each app on this machine apart. */
  findStorage(machineId: string): DataDriver | undefined {
    return [...this.sources.values()]
      .map(({ driver }) => driver as Partial<DataDriver>)
      .find(({ dataOf }) => dataOf === machineId) as DataDriver | undefined;
  }

  /** The images that Git has for an app and that it wasn't started with, where a driver can tell. */
  undeployedImages(appId: string): Record<string, string> {
    return this.filesOf(appId)?.undeployed?.images ?? {};
  }

  /** Throws while the files of this app, or of any app, are being put back or removed. */
  refuseHeld(appId?: string): void {
    for (const [id, reason] of this.records.held) {
      if (appId !== undefined && id !== appId) continue;
      // Nothing can start there, or finish what was begun.
      const [machineId] = id.split("/", 1);
      if (!this.machines.some((one) => one.id === machineId)) continue;
      // Nothing can bring back an app that is on its way back and was deleted somewhere else meanwhile.
      if (this.isGoingBack(id) && !this.find("apps", id)) continue;
      throw new Problem(reason, 409);
    }
  }

  /** The services that would get a version again from which somebody went back. */
  blockedIn(appId: string, images: Record<string, string>): string[] {
    return (this.records.blocked.get(appId) ?? []).flatMap(
      ({ service, image }) =>
        sameImage(images[service] ?? "", image) ? [service] : [],
    );
  }

  /** The images behind `App.blocked`. */
  blockedInGit(app: App): { service: string; image: string }[] {
    const files = this.filesOf(app.id);
    if (!files || this.isGoingBack(app.id)) return [];
    const { undeployed, runs } = files;
    const seen = this.seenInGit.get(app.id);
    return (this.records.blocked.get(app.id) ?? []).filter((blocked) => {
      const { service, image } = blocked;
      const known =
        undeployed?.images?.[service] ??
        // Once the app was started from another commit, this says nothing anymore.
        (seen && seen.runs === runs ? seen.images[service] : undefined);
      // With changes besides the versions, nobody can tell here which ones Git has.
      const isUnclear = !known && undeployed && !undeployed.images;
      // Otherwise the app runs what Git has.
      const running = app.services.find(({ name }) => name === service)?.image;
      const isInGit = isUnclear || sameImage(known ?? running ?? "", image);
      return isInGit && !this.isProposed(app, blocked);
    });
  }

  /** Whether the page of the app shows a proposal with this blocked image. */
  private isProposed(
    app: App,
    { service, image }: { service: string; image: string },
  ): boolean {
    return [...this.sources.values()]
      .flatMap(({ known }) => this.updatesFor(app, known))
      .some(
        (update) =>
          update.blocked && sameImage(update.images[service] ?? "", image),
      );
  }

  /** Notes what the den itself has just read in Git or put there, because a driver may not know it yet. */
  sawInGit(appId: string, images: Record<string, string>): void {
    this.seenInGit.set(appId, { images, runs: this.filesOf(appId)?.runs });
    this.set("apps", this.joinEntries("apps"));
  }

  /** Whether the page of the app offers to allow every blocked version among these images. */
  offersToAllow(app: App, images: Record<string, string>): boolean {
    const inGit = this.blockedInGit(app);
    return (this.records.blocked.get(app.id) ?? [])
      .filter(({ service, image }) => sameImage(images[service] ?? "", image))
      .every((one) => inGit.includes(one) || this.isProposed(app, one));
  }

  isGoingBack(appId: string): boolean {
    return this.records.goingBack.has(appId);
  }

  hasBlocked(appId: string): boolean {
    return (this.records.blocked.get(appId) ?? []).length > 0;
  }

  /** The names of the files in Git that an app is made from, also when they can't be changed. */
  filesBehind(appId: string): string[] {
    return this.filesOf(appId)?.files ?? [];
  }

  private filesOf(appId: string): AppFiles | undefined {
    return this.appFiles.get(appId);
  }

  /** Runs once per report, because every app and every new version looks something up here. */
  private sortFiles(): void {
    this.appFiles = new Map();
    this.fileOwners = new Map();
    for (const { known } of this.sources.values()) {
      for (const one of known.appFiles ?? []) {
        const { appId, files } = one;
        if (!this.appFiles.has(appId)) this.appFiles.set(appId, one);
        for (const file of files) {
          const owners = this.fileOwners.get(file) ?? new Set();
          this.fileOwners.set(file, owners.add(appId));
        }
      }
    }
  }

  private withSettings(app: App): App {
    const files = this.appFiles.get(app.id);
    const isOpen = files && !files.locked;
    return isOpen && this.sources.values().some(savesFiles)
      ? { ...app, settingsInGit: { otherChanges: this.otherChangesFor(app) } }
      : app;
  }

  private withUpdates(app: App): App {
    const updates = [...this.sources.values()]
      .flatMap(({ known }) => this.updatesFor(app, known))
      .map(
        ({
          files: _files,
          images: _images,
          contents: _contents,
          replaces: _replaces,
          ...update
        }) => update,
      );
    if (updates.length === 0) return app;
    // The first is the one that a single button accepts. A small step comes before a big one.
    const rank = ({ accepted, problem, major }: (typeof updates)[number]) =>
      accepted ? 0 : problem ? 3 : major ? 2 : 1;
    updates.sort((a, b) => rank(a) - rank(b));
    const isReady = updates.some(({ problem }) => problem === undefined);
    return {
      ...app,
      updateAvailable: app.updateAvailable || isReady,
      updates,
      otherChanges: this.otherChangesFor(app),
    };
  }

  /**
   * Leaves out the versions that were accepted and the settings that were saved here, because the pages
   * show those as unfinished.
   */
  private otherChangesFor(app: App): OtherChanges | undefined {
    const { undeployed } = this.appFiles.get(app.id) ?? {};
    if (!undeployed) return undefined;
    const { images, contents, ...changes } = undeployed;
    const accepted = [...this.sources.values()]
      .flatMap(({ known }) => this.updatesFor(app, known))
      .filter((update) => update.accepted);
    const isKnown =
      images &&
      Object.entries(images).every(
        ([service, image]) =>
          runs(app, { images: { [service]: image } }) ||
          accepted.some((update) => update.images[service] === image),
      );
    // Whatever these files had besides the settings was shown to the person who saved them.
    const isSaved = Object.entries(contents).every(([file, content]) =>
      accepted.some((update) => update.contents?.[file] === content),
    );
    return isKnown || isSaved ? undefined : changes;
  }

  /**
   * The versions that change a file of this app. What one says about itself doesn't count: it belongs to
   * an app only because of its files, and it can be accepted only if it changes nothing else.
   */
  private updatesFor(app: App, known: Source["known"]): ProposedUpdate[] {
    const { runs: commit } = this.appFiles.get(app.id) ?? {};
    return (known.updates ?? []).flatMap((update) => {
      const owned = update.files.map(
        (file) => this.fileOwners.get(file) ?? new Set(),
      );
      if (!owned.some((apps) => apps.has(app.id))) return [];
      if (update.accepted) {
        // An app starts from the newest commit. If that start had begun before the settings were saved,
        // `checkSettings` finds out and changes `replaces`.
        const isDone = update.settings
          ? commit !== undefined && commit !== update.replaces
          : runs(app, update);
        return isDone ? [] : [update];
      }
      if (this.blockedIn(app.id, update.images).length > 0) {
        return [
          {
            ...update,
            problem: "You went back from this version.",
            blocked: true,
            waiting: undefined,
          },
        ];
      }
      const problem = owned.some((apps) => apps.size > 1 || !apps.has(app.id))
        ? "It changes more than this app, so it can't be accepted here."
        : update.problem;
      if (problem === update.problem) return [update];
      return [{ ...update, problem, waiting: undefined }];
    });
  }

  /** The driver that knows an app often can't see the storage below it, so the pools fill that in. */
  private withDataSize<T extends object>(app: T): T {
    if ("dataBytes" in app || !("id" in app)) return app;
    let dataBytes: number | undefined;
    for (const { known } of this.sources.values()) {
      for (const pool of known.pools ?? []) {
        for (const { appId, bytes } of pool.contents) {
          if (appId === app.id) dataBytes = (dataBytes ?? 0) + bytes;
        }
      }
    }
    return dataBytes === undefined ? app : { ...app, dataBytes };
  }
}

/**
 * The same version can be written with and without the id of its content. When both have one, it decides,
 * because a tag can move.
 */
export function sameImage(a: string, b: string): boolean {
  const [name, content] = a.split("@");
  const [otherName, otherContent] = b.split("@");
  return (
    name === otherName &&
    (!content || !otherContent || content === otherContent)
  );
}

/** The version in the name of an image, for example "10.11.5". */
const tagOf = (image: string) =>
  /:([^:/]+)$/.exec(image.split("@")[0]!)?.[1] ?? "latest";

function savesFiles(
  source: Source,
): source is Source & { driver: UpdatesDriver } {
  return "saveSettings" in source.driver;
}

function runs(app: App, { images }: Pick<ProposedUpdate, "images">): boolean {
  return Object.entries(images).every(([service, image]) =>
    app.services.some((one) => one.name === service && one.image === image),
  );
}

/** A storage driver guesses the app from a folder's name, and only the den knows whether it exists. */
function withRealApps(pool: Pool, appIds: Set<string>): Pool {
  return {
    ...pool,
    contents: pool.contents.map(({ appId, ...rest }) =>
      appId && appIds.has(appId) ? { ...rest, appId } : rest,
    ),
  };
}
