import {
  type MachinesDriver,
  type AppFiles,
  type AppsDriver,
  type BackupsDriver,
  type Driver,
  type DriverUpdate,
  Problem,
  type ProposedUpdate,
  type UpdatesDriver,
  type VmsDriver,
} from "./drivers.ts";
import type {
  Alert,
  App,
  Connection,
  Dens,
  DenState,
  Machine,
  NotificationCount,
  Profile,
  Operation,
  OtherChanges,
  Pool,
  StateMessage,
} from "./types.ts";
import { bookmarkOf } from "./home-links.ts";

type ListedMachine = Pick<Machine, "id" | "name" | "canSetUpAgain">;

const ownedKeys = [
  "apps",
  "bookmarks",
  "vms",
  "loads",
  "pastLoads",
  "pools",
  "shares",
  "snapshots",
  "backups",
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
  backups: BackupsDriver;
};
/** What a driver of that kind can do. */
const abilities = {
  apps: "changeApp",
  automations: "runAutomation",
  configSources: "applyConfig",
  vms: "changeVm",
  backups: "backUp",
} satisfies { [K in keyof Owners]: keyof Owners[K] };

type Source = {
  driver: Driver;
  connection: Connection;
  known: Omit<DriverUpdate, "connection" | "events">;
};

/** Receives a `StateMessage` as JSON. */
export type Listener = (json: string) => void;

export type UnsavedVersion = {
  problem: string;
  /** Set once it has gone on for a while. */
  alert?: Alert;
};

const burstMs = 100;
/** Each machine says every ten seconds how busy it is, at a moment of its own. A phone hears of them together. */
const loadsMs = 5_000;
const byMachine = new Set<keyof DenState>([
  ...(["loads", "pastLoads"] satisfies (keyof NonNullable<
    StateMessage["changed"]
  >)[]),
]);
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
  /** Of the lists by machine, those with a machine that no browser has heard of yet. */
  private readonly urgent = new Set<keyof DenState>();
  private timer: Timer | undefined;
  /** Versions that the den itself couldn't write into Git, by app. */
  private unsaved: ReadonlyMap<string, UnsavedVersion> = new Map();
  private lateTimer: Timer | undefined;

  constructor(
    /** The list may change later. `machinesChanged` then has to be called. */
    private readonly machines: readonly ListedMachine[],
    drivers: Driver[],
    private readonly lateMs = loadsMs,
  ) {
    for (const driver of drivers) this.addSource(driver);
    this.current = {
      connections: this.joinConnections(),
      machines: this.joinMachines(),
      apps: [],
      bookmarks: [],
      vms: [],
      loads: [],
      pastLoads: [],
      pools: [],
      shares: [],
      snapshots: [],
      backups: [],
      alerts: [],
      automations: [],
      configSources: [],
      operations: [],
      notifications: { unread: 0, revision: 0 },
      profile: {},
      dens: { role: "main" },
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
      connection: { ...wordsOf(driver), state: "connecting" },
      known: {},
    });
  }

  report(driverId: string, update: DriverUpdate): void {
    const source = this.sources.get(driverId);
    if (!source) throw new Error(`Unknown driver ${driverId}.`);

    const { connection, events: _, ...entries } = update;
    if (connection) {
      const { answeredAt } = source.connection;
      source.connection = {
        ...wordsOf(source.driver),
        answeredAt,
        ...connection,
      };
    }
    // That comes every few seconds, and each browser would hear that the system has answered again.
    const isOnlyLoads = Object.keys(update).every((key) =>
      byMachine.has(key as keyof DenState),
    );
    if (source.connection.state === "connected" && !isOnlyLoads) {
      source.connection.answeredAt = new Date().toISOString();
    }
    if (!isOnlyLoads) this.set("connections", this.joinConnections());

    for (const [key, value] of Object.entries(entries)) {
      if (value !== undefined) Object.assign(source.known, { [key]: value });
    }
    if (entries.appFiles) {
      this.sortFiles();
      this.offerVersions();
    }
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

  setDens(dens: Dens): void {
    this.set("dens", dens);
  }

  setProfile(profile: Profile): void {
    this.set("profile", profile);
    this.set("bookmarks", this.joinEntries("bookmarks"));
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

  /** The drivers of a kind, for what doesn't start with an entry of the state. */
  appsDrivers(): AppsDriver[] {
    return [...this.sources.values()].flatMap(({ driver }) =>
      "changeApp" in driver ? [driver as AppsDriver] : [],
    );
  }

  machinesDriver(machineId: string): MachinesDriver | undefined {
    return this.sources
      .values()
      .flatMap(({ driver }) =>
        "changeMachine" in driver ? [driver as MachinesDriver] : [],
      )
      .find((driver) => driver.hasMachine(machineId));
  }

  /** By the id of a connection. */
  driver(id: string): Driver | undefined {
    return this.sources.get(id)?.driver;
  }

  updatesDriver(): UpdatesDriver | undefined {
    return this.sources.values().find(savesFiles)?.driver;
  }

  /** Afterwards, the page of each app says why its version isn't in Git. */
  setUnsaved(unsaved: ReadonlyMap<string, UnsavedVersion>): void {
    this.unsaved = unsaved;
    this.set("apps", this.joinEntries("apps"));
    this.set("alerts", this.joinEntries("alerts"));
  }

  /** Apps that run other images than Git names, because those are gone. See `AppFiles.renewed`. */
  renewedImages() {
    return [...this.appFiles.values()].flatMap(({ appId, renewed }) => {
      const found = renewed && this.find("apps", appId);
      return found
        ? [{ app: found.entry, driver: found.driver, ...renewed }]
        : [];
    });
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
    if (!own || !source) return undefined;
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
    if (byMachine.has(key) && hasNewMachine(this.sent.get(key), value)) {
      // Whoever looks waits for these numbers.
      this.urgent.add(key);
    } else if (byMachine.has(key)) {
      this.lateTimer ??= setTimeout(() => {
        this.lateTimer = undefined;
        this.flush([...byMachine]);
      }, this.lateMs);
      return;
    }
    this.timer ??= setTimeout(() => {
      this.timer = undefined;
      this.flush(
        [...this.touched].filter(
          (one) => !byMachine.has(one) || this.urgent.has(one),
        ),
      );
    }, burstMs);
  }

  private flush(keys: (keyof DenState)[]): void {
    const changes: string[] = [];
    const parts: string[] = [];
    for (const key of keys) {
      this.touched.delete(key);
      this.urgent.delete(key);
      const json = JSON.stringify(this.current[key]);
      if (json === this.sent.get(key)) continue;
      const changed = byMachine.has(key) && changedIn(this.sent.get(key), json);
      this.sent.set(key, json);
      if (changed) parts.push(`"${key}":${changed}`);
      else changes.push(`"${key}":${json}`);
    }
    if (parts.length > 0) changes.push(`"changed":{${parts.join(",")}}`);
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
    return this.machines.map(({ id, name, canSetUpAgain }) => {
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
        canSetUpAgain,
      };
    });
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
    for (const { known } of this.sources.values()) {
      for (const entry of known[key] ?? []) {
        // The first driver keeps an id that two of them report.
        if ("id" in entry) {
          if (seen.has(entry.id)) continue;
          seen.add(entry.id);
        }
        if (key === "apps") {
          const app = this.withDataSize(entry as App);
          const problem = this.unsaved.get(app.id)?.problem;
          joined.push({
            ...this.withSettings(this.withUpdates(app)),
            ...(problem && { unsavedVersion: problem }),
          });
        } else if ("contents" in entry)
          joined.push(withRealApps(entry, appIds));
        else joined.push(entry);
      }
    }
    if (key === "alerts") {
      for (const { alert } of this.unsaved.values()) {
        if (alert) joined.push(alert);
      }
    }
    if (key === "bookmarks") {
      joined.push(...(this.current.profile.home?.links ?? []).map(bookmarkOf));
    }
    return joined as DenState[K];
  }

  private offerVersions(): void {
    const all = [...this.sources.values()];
    const found = all.flatMap(({ known }) =>
      (known.appFiles ?? []).flatMap((one) => one.found ?? []),
    );
    for (const { driver } of all) {
      (driver as Partial<UpdatesDriver>).offerVersions?.(found);
    }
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
    return this.appFiles.has(app.id) && this.sources.values().some(savesFiles)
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
    const canUpdate = updates.some(({ problem }) => problem === undefined);
    // A driver that knows what is installed also knows that there is nothing else.
    const isCurrent =
      updates.length === 0 || this.appFiles.get(app.id)?.images !== undefined;
    if (!app.updateAvailable && !canUpdate && isCurrent) {
      const actions = app.actions.filter((one) => one !== "update");
      app = { ...app, actions };
    }
    if (updates.length === 0) return app;
    // The first is the one that a single button accepts. A small step comes before a big one.
    const rank = ({
      accepted,
      problem,
      major,
      unsure,
    }: (typeof updates)[number]) =>
      accepted ? 0 : problem ? 4 : major ? 3 : unsure ? 2 : 1;
    updates.sort((a, b) => rank(a) - rank(b));
    return {
      ...app,
      updateAvailable: app.updateAvailable || canUpdate,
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
          this.runs(app, { images: { [service]: image } }) ||
          accepted.some((update) => update.images[service] === image),
      );
    // Whatever these files had besides the settings was shown to the person who saved them.
    const isSaved = Object.entries(contents).every(([file, content]) =>
      accepted.some((update) => update.contents?.[file] === content),
    );
    return isKnown || isSaved ? undefined : changes;
  }

  isHomeDen({ id }: Pick<App, "id">): boolean {
    const { dens } = this.current;
    return dens.role === "main" && dens.home?.appId === id;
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
          : this.runs(app, update);
        return isDone ? [] : [update];
      }
      const problem = owned.some((apps) => apps.size > 1 || !apps.has(app.id))
        ? "This version also changes other apps, so it can't be accepted here."
        : this.isHomeDen(app)
          ? "The home den gets each version from the main den, once that works."
          : update.problem;
      if (problem === update.problem) return [update];
      return [{ ...update, problem }];
    });
  }

  private runs(app: App, { images }: Pick<ProposedUpdate, "images">): boolean {
    const own = this.appFiles.get(app.id)?.images;
    return Object.entries(images).every(([service, image]) =>
      own
        ? own[service] === image
        : app.services.some(
            (one) => one.name === service && one.image === image,
          ),
    );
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

const wordsOf = ({ id, name, purpose, isMachine }: Driver) => ({
  ...{ id, name },
  ...(purpose !== undefined && { purpose }),
  ...(isMachine && { isMachine }),
});

function savesFiles(
  source: Source,
): source is Source & { driver: UpdatesDriver } {
  return "saveSettings" in source.driver;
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

function hasNewMachine(before = "[]", after: unknown): boolean {
  const known = new Set(
    (JSON.parse(before) as { machineId: string }[]).map((one) => one.machineId),
  );
  return (after as { machineId: string }[]).some(
    ({ machineId }) => !known.has(machineId),
  );
}

/** The entries that have changed. Undefined when there are others than before, so that all have to be sent. */
function changedIn(before = "[]", after: string): string | undefined {
  const [old, now] = [before, after].map((json) => {
    const list = JSON.parse(json) as { machineId: string }[];
    return new Map(list.map((one) => [one.machineId, JSON.stringify(one)]));
  }) as [Map<string, string>, Map<string, string>];
  const isSame = old.size === now.size && old.keys().every((id) => now.has(id));
  if (!isSame) return undefined;
  const changed = [...now].flatMap(([id, one]) =>
    one === old.get(id) ? [] : [one],
  );
  return `[${changed.join(",")}]`;
}
