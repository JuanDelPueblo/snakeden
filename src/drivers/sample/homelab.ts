import {
  debianUpdates,
  newest,
  sampleChanges,
  updatesOf,
  versionFrom,
  versionOf,
} from "./system.ts";
import { contentId } from "../../core/content-id.ts";
import type {
  ProposedUpdate,
  Undeployed,
  VmCopySnapshot,
} from "../../core/drivers.ts";
import type { SampleKind } from "../../core/settings.ts";
import type {
  Alert,
  App,
  AppLink,
  AppService,
  Automation,
  Bookmark,
  ConfigSource,
  Machine,
  MachineBackups,
  MachineSystem,
  Pool,
  RunState,
  Share,
  SnapshotSchedule,
  SystemDisk,
  Vm,
} from "../../core/types.ts";
import { automationsIn, failedRun, sampleTimeZone } from "./automations.ts";
import { sampleBackups, sampleHomeAssistantCopies } from "./backups.ts";
import { fileOf, filesOf } from "./files.ts";
import {
  calmUps,
  folderAlerts,
  debianChanges,
  machineChanges,
  sampleShares,
  sampleSnapshots,
  sampleUps,
} from "./folders.ts";
import {
  machineFile,
  samplePasswords,
  sampleSettings,
} from "./machine-settings.ts";

/** Everything that the pretend homelab holds. The drivers change it in place. */
export type Homelab = {
  machines: Machine[];
  /** What each machine says about itself, by its id. */
  systems: Map<string, SampleSystem>;
  apps: App[];
  bookmarks: Bookmark[];
  vms: Vm[];
  pools: Pool[];
  shares: Share[];
  snapshots: SnapshotSchedule[];
  backups: MachineBackups[];
  alerts: Alert[];
  storageAlerts: Alert[];
  automations: Automation[];
  configSources: ConfigSource[];
  /** Versions that were proposed in Git, with their release notes. */
  proposals: Proposal[];
  /** What Git has for an app and nobody has installed yet, by the id of the app. */
  undeployed: Map<string, Undeployed>;
  /** What Git has, by the id of the app and then by the name of the file. */
  files: Map<string, Map<string, string>>;
  /** The settings and secrets of the machines themselves in Git, by the name of the file. */
  machineFiles: Map<string, string>;
  /** Snapshots of VM disk copies, by the dataset of the copies such as "tank/vms/home-assistant". */
  vmCopies: Map<string, { disk: string; copies: VmCopySnapshot[] }>;
  /** Disks that the machine has, including ones that no VM uses now. */
  knownDisks: Set<string>;
  /** Disks that a restore made, which no VM has in its settings yet. */
  restoredDisks: Set<string>;
  /** How often each app was started from its files. That stands for the commit that it runs. */
  starts: Map<string, number>;
  /** Whether the next new version of an app that runs doesn't work. */
  nextUpdateFails?: boolean;
};
export type SampleSystem = {
  system: MachineSystem;
  alerts: Alert[];
  /** The version of the system that runs. */
  version: { id: string; name: string };
};
export type Proposal = {
  update: ProposedUpdate;
  notes?: string;
  /** What Git had before it was accepted, by the name of the file. */
  before?: Map<string, string>;
};

const GB = 1e9;
const TB = 1e12;
export const GiB = 2 ** 30;
const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;

export const home = "home-server";
export const cloud = "cloud-server";
const workshop = "workshop-server";
export const backup = "backup-server";
export const garage = "garage-server";
/** This one has a Debian of its own. */
export const office = "office-server";

/** This one ignores every request to shut down. */
export const stubbornVm = "Old accounting";

const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

export function buildHomelab(kind: SampleKind): Homelab {
  if (kind === "empty") {
    return {
      machines: machines()
        .filter(({ id }) => id === home)
        // Without GitHub, nothing about it can change.
        .map(({ ups: _, dns: __, canChange: ___, ...machine }) => machine),
      systems: new Map([[home, homeSystem()]]),
      apps: [],
      bookmarks: [],
      vms: [],
      pools: [],
      shares: [],
      snapshots: [],
      vmCopies: new Map(),
      knownDisks: new Set(),
      restoredDisks: new Set(),
      backups: sampleBackups([home], [], true, []).map((one) => ({
        ...{ ...one, hasPassword: false, targets: [], items: [] },
      })),
      alerts: [],
      storageAlerts: [],
      automations: [],
      configSources: [],
      proposals: [],
      undeployed: new Map(),
      files: new Map(),
      machineFiles: new Map(),
      starts: new Map(),
    };
  }
  const allApps = apps();
  /** Counts the last number down that isn't zero already. */
  const versionBefore = (image: string) =>
    image.replace(/([1-9]\d*)(?=(?:\.0+)*\D*$)/, (last) =>
      String(Number(last) - 1),
    );
  for (const [i, app] of allApps.entries()) {
    app.installed = `installed-${i}`;
    if (!isNeeded(app)) app.canRemove = true;
    if (app.name === "Navidrome" || app.name === "Audiobookshelf") {
      app.updatesItself = true;
    }
    if (app.state === "unknown") continue;
    app.automations = { timeZone: sampleTimeZone() };
    app.earlier = [2 * day, 16 * day].map((age, step) => ({
      id: `earlier-${step}`,
      at: ago(age + i * hour),
      before: "update",
      images: app.services.map(({ name, image }) => ({
        service: name,
        image:
          step === 0
            ? versionBefore(image)
            : versionBefore(versionBefore(image)),
      })),
    }));
  }
  const files = new Map(allApps.map((app) => [app.id, new Map(filesOf(app))]));
  const homeCopies = sampleHomeAssistantCopies();
  const allVms = vms();
  const homelab: Homelab = {
    machines: machines(),
    systems: new Map([
      [home, homeSystem()],
      [cloud, cloudSystem()],
      [workshop, plainSystem(versionFrom(28), "sda", 120, 21, ago(28 * hour))],
      [backup, pausedSystem()],
      [garage, garageSystem()],
      [office, officeSystem()],
    ]),
    apps: allApps,
    bookmarks: [
      {
        name: "Router",
        url: "https://router.example.com",
        icon: icon("openwrt"),
        group: "Network",
      },
      {
        name: "Printer",
        url: "https://printer.example.com",
        icon: icon("cups"),
        group: "Network",
      },
    ],
    vms: allVms,
    pools: pools(),
    shares: sampleShares(home),
    snapshots: sampleSnapshots(home),
    backups: sampleBackups(
      [home, cloud, garage],
      allApps,
      kind === "calm",
      homeCopies,
    ),
    alerts: alerts(),
    storageAlerts: storageAlerts(),
    automations: allApps.flatMap((app) =>
      automationsIn(app, files.get(app.id), lastRuns),
    ),
    configSources: configSources(),
    proposals: proposals(),
    undeployed: new Map([[grafana, clockChange(files)]]),
    files,
    machineFiles: new Map([
      [machineFile(home), sampleSettings],
      samplePasswords(home),
    ]),
    vmCopies: new Map([
      [
        "tank/vms/home-assistant",
        { disk: "fast/vms/home-assistant", copies: homeCopies },
      ],
    ]),
    knownDisks: new Set(allVms.flatMap(({ disk }) => (disk ? [disk] : []))),
    restoredDisks: new Set(),
    starts: new Map(),
  };
  return kind === "calm" ? calm(homelab) : homelab;
}

/** The same homelab on a day without a single problem. */
function calm(homelab: Homelab): Homelab {
  for (const machine of homelab.machines) {
    machine.online = true;
    delete machine.offlineSince;
    delete machine.canSetUpAgain;
    if (machine.ups) machine.ups = calmUps();
  }
  for (const { system, alerts } of homelab.systems.values()) {
    alerts.length = 0;
    delete system.restartNeededSince;
    delete system.agentUpdate;
    for (const disk of system.disks) {
      if (disk.condition === "failing") disk.condition = "healthy";
      delete disk.problem;
      if (disk.temperatureC)
        disk.temperatureC = Math.min(disk.temperatureC, 40);
    }
    for (const one of system.fileSystems) {
      const { usage } = one;
      delete one.level;
      usage.usedBytes = Math.min(usage.usedBytes, 0.6 * usage.totalBytes);
    }
    const { checkedAt = "", debian } = system.updates ?? {};
    system.updates = debian
      ? { checkedAt, debian: { ...debian, waiting: [], count: 0 } }
      : updatesOf(newest(), checkedAt);
    system.changedFiles = { files: [] };
  }
  for (const app of homelab.apps) {
    if (app.state === "stopped") continue;
    setAppState(app, "running");
    app.updateAvailable = false;
  }
  for (const pool of homelab.pools) {
    pool.condition = "healthy";
    pool.toleratesFailures = 1;
    delete pool.problem;
    delete pool.advice;
    for (const disk of pool.disks) disk.condition = "healthy";
  }
  for (const share of homelab.shares) delete share.problem;
  for (const automation of homelab.automations) {
    if (automation.lastRun) {
      automation.lastRun = { at: automation.lastRun.at, succeeded: true };
    }
  }
  for (const source of homelab.configSources) source.changes = [];
  homelab.proposals = [];
  homelab.undeployed.clear();
  homelab.alerts = [];
  homelab.storageAlerts = [];
  return homelab;
}

export function setAppState(app: App, state: RunState): void {
  app.state = state;
  for (const service of app.services) service.state = state;
  // One broken service is enough to make the whole app unhealthy.
  if (state !== "unhealthy") return;
  for (const service of app.services.slice(1)) service.state = "running";
}

/** SnakeDen itself, and what leads people to it. */
const isNeeded = ({ name }: App) => name === "Caddy" || name === "SnakeDen";

/** The app works again. */
export function forgetTrouble(homelab: Homelab, { id }: App): void {
  homelab.alerts = homelab.alerts.filter(({ appId }) => appId !== id);
}

/** What an app offers depends on its state, and on whether SnakeDen itself needs it. */
export function withActions(app: App, proposals: Proposal[]): App {
  const isProposed = proposals.some(({ update }) =>
    update.files.includes(fileOf(app.id)),
  );
  const update = app.updateAvailable || isProposed ? (["update"] as const) : [];
  const actions = {
    running: ["restart", "stop", ...update],
    unhealthy: ["restart", "stop", ...update],
    partial: ["start", "restart", "stop", ...update],
    stopped: ["start", ...update],
    starting: [],
    unknown: [],
  } satisfies Record<RunState, App["actions"]>;
  return {
    ...app,
    actions: actions[app.state].filter(
      (action) => !isNeeded(app) || action !== "stop",
    ),
  };
}

function icon(name: string): string {
  return `https://cdn.jsdelivr.net/gh/homarr-labs/dashboard-icons/svg/${name}.svg`;
}

function machines(): Machine[] {
  return [
    {
      id: home,
      name: "Home server",
      online: true,
      capabilities: ["apps", "storage", "vms"],
      tellsLoad: true,
      canChange: true,
      startedAt: ago(41 * day),
      ups: sampleUps(),
      dns: {
        ...{ appId: `${home}/pi-hole`, name: "Pi-hole", answers: true },
        ...{ names: 14, missing: [], blocks: true },
      },
    },
    {
      id: cloud,
      name: "Cloud server",
      online: true,
      capabilities: ["apps"],
      tellsLoad: true,
      startedAt: ago(9 * day),
    },
    {
      id: workshop,
      name: "Workshop server",
      online: false,
      offlineSince: ago(26 * hour),
      canSetUpAgain: true,
      capabilities: ["apps"],
      tellsLoad: true,
      startedAt: ago(12 * day),
    },
    {
      id: backup,
      name: "Backup server",
      online: true,
      capabilities: ["apps"],
      tellsLoad: true,
      startedAt: ago(63 * day),
    },
    {
      id: garage,
      name: "Garage server",
      online: true,
      capabilities: ["apps"],
      tellsLoad: true,
      startedAt: ago(18 * day),
    },
    {
      id: office,
      name: "Office server",
      online: true,
      capabilities: ["apps"],
      tellsLoad: true,
      startedAt: ago(33 * day),
    },
  ];
}

const almaLinux = "AlmaLinux 10.3";

/** The one with the pools. */
function homeSystem(): SampleSystem {
  const runs = versionFrom(4);
  const own = plainSystem(runs, "nvme2n1", 500, 182);
  own.system.updates = updatesOf(runs, ago(5 * hour), {
    available: { since: ago(3 * day), isDownloaded: true },
  });
  own.system.previous = versionOf(versionFrom(11));
  own.system.changedFiles = sampleChanges();
  const inPools = pools().flatMap(({ disks }) => disks);
  own.system.disks.push(
    ...inPools.map((disk): SystemDisk => ({
      ...disk,
      id: `home-${disk.name}`,
      condition: disk.condition === "failed" ? "failing" : "healthy",
      problem:
        disk.condition === "failed"
          ? "The disk doesn't answer anymore."
          : undefined,
      hoursOn: 21_400,
      canTest: disk.condition === "healthy",
    })),
  );
  return own;
}

/** A machine about which there is little to say. The sizes are in gigabytes. */
function plainSystem(
  version: string,
  disk: string,
  size: number,
  used: number,
  checkedAt = ago(2 * hour),
): SampleSystem {
  return {
    version: versionOf(version),
    alerts: [],
    system: {
      name: almaLinux,
      bootId: crypto.randomUUID(),
      disks: [
        {
          id: disk,
          name: disk,
          model: "Samsung SSD 870 EVO",
          sizeBytes: size * GB,
          kind: "ssd",
          condition: "healthy",
          temperatureC: 36,
          hoursOn: 9800,
          canTest: true,
        },
      ],
      fileSystems: [
        {
          path: "/",
          fsType: "xfs",
          device: disk + (disk.startsWith("nvme") ? "p3" : "3"),
          diskIds: [disk],
          usage: { usedBytes: used * GB, totalBytes: size * GB },
          appBytes: 0.6 * used * GB,
        },
      ],
      updates: updatesOf(version, checkedAt),
      changedFiles: { files: [] },
    },
  };
}

/** Somebody has gone back to an older version here. */
function pausedSystem(): SampleSystem {
  const runs = versionFrom(6);
  const own = plainSystem(runs, "sda", 2000, 640);
  // It has no apps.
  delete own.system.fileSystems[0]!.appBytes;
  own.system.updates = updatesOf(runs, ago(6 * hour), {
    pausedAt: ago(3 * day),
    available: { since: ago(2 * day) },
  });
  return own;
}

/** A rented machine: its disk says little, and nobody has restarted it into its update. */
function cloudSystem(): SampleSystem {
  return {
    version: versionOf(versionFrom(10)),
    alerts: [
      {
        id: `sample-system:${cloud}/updates/urgent`,
        machineId: cloud,
        source: `sample-system:${cloud}`,
        level: "warning",
        part: "updates",
        title: "An update for Cloud server closes a serious security hole",
        since: ago(8 * day),
      },
    ],
    system: {
      name: almaLinux,
      bootId: "8c1c5b8e-3f0a-4a52-9c4e-0f6f2f1f7a11",
      disks: [
        {
          id: "cloud-1",
          name: "vda",
          sizeBytes: 80 * GB,
          kind: "unknown",
          condition: "unknown",
        },
      ],
      fileSystems: [
        {
          path: "/",
          fsType: "ext4",
          device: "vda1",
          diskIds: ["cloud-1"],
          usage: { usedBytes: 31 * GB, totalBytes: 80 * GB },
          appBytes: 19 * GB,
        },
      ],
      updates: updatesOf(versionFrom(10), ago(3 * hour), {
        available: { since: ago(8 * day), isDownloaded: true, isUrgent: true },
      }),
      changedFiles: { files: [] },
      agentUpdate: true,
    },
  };
}

/** Its owner has installed Debian. */
function officeSystem(): SampleSystem {
  const own = plainSystem(newest(), "nvme0n1", 250, 38);
  delete own.system.changedFiles;
  own.system.name = "Debian GNU/Linux 13 (trixie)";
  own.system.host = "debian";
  own.system.updates = { checkedAt: ago(7 * hour), debian: debianUpdates() };
  own.system.restartNeededSince = ago(2 * day);
  return own;
}

/** An old machine full of disks. */
function garageSystem(): SampleSystem {
  const source = `sample-system:${garage}`;
  const alert = (
    id: string,
    level: Alert["level"],
    title: string,
    since: number,
    about: Pick<Alert, "diskId" | "part" | "isAboutStorage">,
  ): Alert => ({
    id: `${source}/${id}`,
    machineId: garage,
    source,
    level,
    title,
    since: ago(since),
    ...about,
  });
  return {
    version: versionOf(versionFrom(18)),
    alerts: [
      alert(
        "failing/garage-1",
        "critical",
        "Disk sda in Garage server is failing",
        2 * day,
        { diskId: "garage-1", isAboutStorage: true },
      ),
      alert(
        "hot/garage-2",
        "warning",
        "Disk sdb in Garage server is too hot",
        3 * day,
        { diskId: "garage-2" },
      ),
      alert(
        "full//srv/backups",
        "warning",
        "/srv/backups on Garage server is almost full",
        4 * day,
        { part: "in-use" },
      ),
    ],
    system: {
      name: almaLinux,
      bootId: "2f7f0a57-5c0a-4d0e-8d0a-6f5b1f0a9e22",
      disks: [
        {
          id: "garage-1",
          name: "sda",
          model: "WDC WD40EFRX-68N32N0",
          serial: "WD-WCC7K0000001",
          sizeBytes: 4 * TB,
          kind: "hdd",
          condition: "failing",
          problem: "12 damaged sectors.",
          temperatureC: 38,
          hoursOn: 52_700,
          canTest: true,
          selfTest: { length: "short", passed: false, at: ago(2 * day) },
        },
        {
          id: "garage-2",
          name: "sdb",
          model: "ST4000VN008-2DR166",
          serial: "ZDH00001",
          sizeBytes: 4 * TB,
          kind: "hdd",
          condition: "healthy",
          temperatureC: 61,
          hoursOn: 31_900,
          canTest: true,
          selfTest: { length: "long", passed: true, at: ago(24 * day) },
        },
        {
          id: "garage-3",
          name: "sdc",
          model: "TOSHIBA HDWG480",
          serial: "Y0A0000000FG",
          sizeBytes: 8 * TB,
          kind: "hdd",
          condition: "healthy",
          temperatureC: 37,
          hoursOn: 5200,
          canTest: true,
          selfTest: { length: "long", progress: 0.42 },
        },
        {
          id: "garage-4",
          name: "nvme0n1",
          model: "Samsung SSD 970 EVO Plus 250GB",
          serial: "S4EUNX0R000001B",
          sizeBytes: 250 * GB,
          kind: "ssd",
          condition: "healthy",
          temperatureC: 44,
          hoursOn: 700,
          canTest: true,
        },
      ],
      fileSystems: [
        {
          path: "/",
          fsType: "xfs",
          device: "nvme0n1p3",
          diskIds: ["garage-4"],
          usage: { usedBytes: 41 * GB, totalBytes: 250 * GB },
          appBytes: 22 * GB,
        },
        {
          path: "/srv/backups",
          fsType: "ext4",
          device: "sda1",
          diskIds: ["garage-1"],
          usage: { usedBytes: 3.96 * TB, totalBytes: 4 * TB },
          level: "warning",
        },
        {
          path: "/srv/recordings",
          fsType: "xfs",
          device: "sdc1",
          diskIds: ["garage-3"],
          usage: { usedBytes: 5.1 * TB, totalBytes: 8 * TB },
        },
      ],
      updates: updatesOf(versionFrom(18), ago(31 * hour), {
        problem:
          "This machine can't reach the server with its updates. Check its internet connection, and try again.",
        available: { since: ago(2 * day) },
      }),
      changedFiles: { files: [] },
      previous: versionOf(versionFrom(32)),
    },
  };
}

function app(
  machineId: string,
  name: string,
  group: string,
  description: string,
  images: Record<string, string>,
  more: Partial<App> & { iconName?: string } = {},
): App {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  const { iconName = slug, ...rest } = more;
  const state = rest.state ?? "running";
  const services = Object.entries(images).map(
    ([service, image]): AppService => ({ name: service, image, state }),
  );
  const links: AppLink[] = [
    { label: "Open", url: `https://${slug}.example.com` },
  ];
  const app: App = {
    id: `${machineId}/${slug}`,
    machineId,
    name,
    group,
    description,
    icon: icon(iconName),
    state,
    services,
    links,
    updateAvailable: false,
    actions: [],
    ...rest,
  };
  setAppState(app, state);
  return app;
}

function apps(): App[] {
  return [
    app(home, "Jellyfin", "Media", "Films, series and music", {
      jellyfin: "jellyfin/jellyfin:10.11.4",
    }),
    app(home, "Immich", "Media", "Photos and videos from every phone", {
      server: "ghcr.io/immich-app/immich-server:v2.4.1",
      "machine-learning": "ghcr.io/immich-app/immich-machine-learning:v2.4.1",
      database: "ghcr.io/immich-app/postgres:14",
      cache: "docker.io/valkey/valkey:9",
    }),
    app(home, "Audiobookshelf", "Media", "Audiobooks and podcasts", {
      audiobookshelf: "ghcr.io/advplyr/audiobookshelf:2.32.1",
    }),
    app(home, "Navidrome", "Media", "Music on every device", {
      navidrome: "deluan/navidrome:0.59.0",
    }),
    mediaApp(),
    app(
      home,
      "Nextcloud",
      "Files",
      "Files, calendars and contacts",
      {
        app: "nextcloud:32-apache",
        cron: "nextcloud:32-apache",
        database: "postgres:18-alpine",
      },
      {
        links: [
          { label: "Open", url: "https://nextcloud.example.com" },
          {
            label: "Settings",
            url: "https://nextcloud.example.com/settings/admin",
          },
        ],
      },
    ),
    app(
      home,
      "Paperless-ngx",
      "Files",
      "Scanned letters and invoices",
      {
        web: "ghcr.io/paperless-ngx/paperless-ngx:2.20.3",
        database: "postgres:18-alpine",
        cache: "redis:8-alpine",
      },
      { state: "unhealthy" },
    ),
    app(home, "Syncthing", "Files", "Keeps folders equal between computers", {
      syncthing: "syncthing/syncthing:2.0.13",
    }),
    app(
      home,
      "Mealie",
      "Household",
      "Recipes and the shopping list",
      { mealie: "ghcr.io/mealie-recipes/mealie:v3.8.0" },
      { state: "stopped" },
    ),
    app(
      home,
      "Grafana",
      "Monitoring",
      "Charts of everything that is measured",
      { grafana: "grafana/grafana:12.3.1", metrics: "prom/prometheus:v3.8.1" },
    ),
    app(home, "Homebox", "Household", "Finds the right box in the attic", {
      homebox: "ghcr.io/sysadminsmedia/homebox:0.22.3",
    }),
    app(home, "Stirling PDF", "Files", "Splits, joins and signs documents", {
      "stirling-pdf": "stirlingtools/stirling-pdf:2.1.4",
    }),
    app(home, "Pi-hole", "Network", "Blocks ads, and knows your apps", {
      pihole: "pihole/pihole:2026.12.0",
    }),
    app(home, "Authelia", "Network", "One login in front of other apps", {
      authelia: "authelia/authelia:4.39.28",
    }),
    app(
      cloud,
      "Vaultwarden",
      "Household",
      "Passwords for the whole family",
      { vaultwarden: "vaultwarden/server:1.35.1" },
      { updateAvailable: true },
    ),
    app(cloud, "Miniflux", "Reading", "News from the sites you follow", {
      miniflux: "miniflux/miniflux:2.2.15",
      database: "postgres:18-alpine",
    }),
    app(cloud, "Uptime Kuma", "Monitoring", "Checks that sites still answer", {
      "uptime-kuma": "louislam/uptime-kuma:2",
    }),
    app(cloud, "Linkding", "Reading", "Pages to read later", {
      linkding: "local/linkding:v1.44.2",
    }),
    app(cloud, "Planka", "Household", "Lists of what is to do", {
      planka: "ghcr.io/plankanban/planka:2.0.0",
      database: "postgres:18-alpine",
    }),
    app(cloud, "Wallos", "Household", "Subscriptions and what they cost", {
      wallos: "bellamy/wallos:4.6.0",
    }),
    app(
      cloud,
      "Forgejo",
      "Development",
      "Git repositories",
      { forgejo: "codeberg.org/forgejo/forgejo:13" },
      {
        links: [
          { label: "Open", url: "https://forgejo.example.com" },
          { label: "Documentation", url: "https://forgejo.org/docs" },
        ],
      },
    ),
    app(
      cloud,
      "Caddy",
      "Network",
      "Gives every app its own address",
      { caddy: "local/caddy:20261213.1" },
      { links: [] },
    ),
    app(
      cloud,
      "SnakeDen",
      "System",
      "Runs your homelab",
      { snakeden: "ghcr.io/example/snakeden:1.0.0" },
      { links: [] },
    ),
    app(
      workshop,
      "OctoPrint",
      "Workshop",
      "Runs the 3D printer",
      { octoprint: "octoprint/octoprint:1.11.4" },
      { state: "unknown" },
    ),
    app(garage, "Frigate", "Security", "Watches the cameras", {
      frigate: "ghcr.io/blakeblackshear/frigate:0.16.3",
    }),
    app(garage, "Duplicati", "Files", "Backs up every computer", {
      duplicati: "duplicati/duplicati:2.2.0.1",
    }),
    app(
      home,
      "Home den",
      "System",
      "Works at home while the main den is away",
      {
        "home-den": "ghcr.io/example/snakeden:1.0.0",
      },
    ),
  ];
}

const grafana = `${home}/grafana`;

const clockChange = (files: Homelab["files"]): Undeployed => ({
  id: "clock",
  files: [
    {
      path: `${grafana}/compose.yaml`,
      url: `https://github.com/example/homelab/blob/main/${grafana}/compose.yaml`,
      diff: `@@ -3,6 +3,6 @@
     image: grafana/grafana:12.3.1
     restart: unless-stopped
     environment:
-      TZ: UTC
+      TZ: Europe/Zurich
     volumes:
       - /mnt/tank/apps/grafana/grafana:/data`,
    },
  ],
  contents: {
    [fileOf(grafana)]: contentId(files.get(grafana)!.get(fileOf(grafana))!),
  },
});

function proposals(): Proposal[] {
  const propose = (
    number: number,
    appId: string,
    images: Record<string, string>,
    [from, to]: [string, string],
    more: Partial<ProposedUpdate> & { notes?: string } = {},
  ): Proposal => {
    const { notes, ...rest } = more;
    return {
      notes,
      update: {
        id: `example/homelab#${number}`,
        commit: `${number}`.repeat(20),
        url: `https://github.com/example/${appId.split("/")[1]}/releases/tag/${to}`,
        changes: Object.keys(images).map((service) => ({ service, from, to })),
        major: false,
        hasNotes: notes !== undefined,
        files: [fileOf(appId)],
        images,
        ...rest,
      },
    };
  };
  return [
    propose(
      41,
      `${home}/jellyfin`,
      { jellyfin: "jellyfin/jellyfin:10.11.5" },
      ["10.11.4", "10.11.5"],
      {
        notes: `10.11.5

- Films with several audio tracks start again on older TVs
- Subtitles keep their place after seeking
- Scanning a large library needs less memory`,
      },
    ),
    propose(
      42,
      `${home}/nextcloud`,
      { app: "nextcloud:33-apache", cron: "nextcloud:33-apache" },
      ["32-apache", "33-apache"],
      {
        major: true,
        highest: ["34-apache"],
        notes: `33.0.0

- The files page has a new look
- Shared calendars show who changed an entry
- PostgreSQL 13 isn't supported anymore

Before the update

Turn off apps that don't support version 33 yet. The first start converts the database and can take a few minutes.`,
      },
    ),
    propose(
      43,
      `${cloud}/miniflux`,
      { miniflux: "miniflux/miniflux:2.2.16" },
      ["2.2.15", "2.2.16"],
      {
        problem:
          "This version also changes other apps, so it can't be accepted here.",
      },
    ),
    propose(44, grafana, { grafana: "grafana/grafana:12.3.2" }, [
      "12.3.1",
      "12.3.2",
    ]),
  ];
}

/** One app whose parts people know by their own names. The app itself has no page to open. */
function mediaApp(): App {
  const parts = [
    ["Sonarr", "Finds and sorts series", "4.0.16"],
    ["Radarr", "Finds and sorts films", "6.0.4"],
    ["Prowlarr", "Knows where to search", "2.3.0"],
  ] as const;
  const service = (label: string) => label.toLowerCase();
  return {
    id: `${home}/media`,
    machineId: home,
    name: "Media",
    group: "Media",
    state: "partial",
    services: parts.map(([label, , version]) => ({
      name: service(label),
      image: `ghcr.io/hotio/${service(label)}:release-${version}`,
      state: label === "Prowlarr" ? "stopped" : "running",
    })),
    links: parts.map(([label, description]) => ({
      label,
      url: `https://${service(label)}.example.com`,
      tile: {
        service: service(label),
        description,
        icon: icon(service(label)),
        group: "Media",
      },
    })),
    updateAvailable: true,
    actions: [],
  };
}

const sampleStates = (): Vm["states"] =>
  [ago(3 * day), ago(20 * day)].map((at) => ({
    ...{ id: at.replace(/[-:]|\.\d+/g, ""), at },
  }));

/** What a pretend VM says about its network. A new one says little, as a real one does at first. */
function sampleNetwork({
  name,
  state,
  address: given = "",
}: Vm): Pick<Vm, "address" | "network"> {
  const isOn = state === "running";
  const known: Record<string, { mac: string; address: string }> = {
    "Home Assistant": { mac: "02:00:00:00:00:01", address: "192.0.2.41" },
    "Windows 11": { mac: "02:00:00:00:00:02", address: "192.0.2.42" },
    "Linux test": { mac: "02:00:00:00:00:03", address: "" },
    [stubbornVm]: { mac: "02:00:00:00:00:04", address: "192.0.2.44" },
  };
  const { mac, address } = known[name] ?? {
    ...{ mac: "02:00:00:00:00:05", address: given },
  };
  const isHome = true as const;
  const main = {
    ...{ name: isOn ? "enp5s0" : "lan", mac, network: "br0", isHome },
    ...(isOn && { isUp: true }),
    addresses: isOn && address ? [address] : [],
  };
  if (!isOn) {
    const inside = {
      ...{ name: "lab", mac: "02:00:00:00:01:03", network: "incusbr0" },
      addresses: [],
    };
    return {
      network: {
        cards: name === "Linux test" ? [main, inside] : [main],
        others: [],
        ...(address && { lastAddress: address }),
      },
    };
  }
  if (name !== "Home Assistant") {
    // This one has no program that says more.
    const cards = [{ ...main, name: "lan" }];
    return {
      ...(address && { address }),
      network: { cards, others: [], hasTools: false },
    };
  }
  const addresses = [address, "2001:db8:12::41"];
  return {
    address,
    network: {
      cards: [{ ...main, addresses }],
      others: [
        {
          name: "tailscale0",
          addresses: ["100.101.102.103", "fd7a:115c:a1e0::6601:6667"],
        },
      ],
      hasTools: true,
    },
  };
}

function vms(): Vm[] {
  const vm = (
    name: string,
    state: RunState,
    cpus: number,
    memory: number,
    startsWithMachine: boolean,
  ): Vm => ({
    id: `${home}/${name.toLowerCase().replaceAll(" ", "-")}`,
    machineId: home,
    name,
    state,
    cpus,
    memoryBytes: memory * GiB,
    startsWithMachine,
    actions: [],
    states: name === "Home Assistant" ? sampleStates() : [],
    disk: `fast/vms/${name.toLowerCase().replaceAll(" ", "-")}`,
  });
  return [
    vm("Home Assistant", "running", 2, 4, true),
    vm("Windows 11", "stopped", 4, 8, false),
    vm("Linux test", "stopped", 2, 2, false),
    vm(stubbornVm, "running", 1, 2, false),
  ];
}

export function withVmActions(vm: Vm): Vm {
  const actions: Vm["actions"] =
    vm.state === "running"
      ? ["restart", "stop"]
      : vm.state === "stopped"
        ? ["start"]
        : [];
  const { address: _, ...rest } = vm;
  return { ...rest, ...sampleNetwork(vm), actions };
}

function pools(): Pool[] {
  const hdd = (name: string, size: number, temperatureC: number) => ({
    name,
    model: "WDC WD80EFPX",
    sizeBytes: size,
    kind: "hdd" as const,
    condition: "healthy" as const,
    temperatureC,
  });
  const ssd = (name: string, temperatureC: number) => ({
    name,
    model: "Samsung SSD 990 PRO",
    sizeBytes: 2 * TB,
    kind: "ssd" as const,
    condition: "healthy" as const,
    temperatureC,
  });
  return [
    {
      id: `${home}/tank`,
      machineId: home,
      name: "tank",
      mountPath: "/mnt/tank",
      condition: "healthy",
      usage: { usedBytes: 11.9 * TB, totalBytes: 21.8 * TB },
      toleratesFailures: 1,
      disks: [
        hdd("sda", 8 * TB, 36),
        hdd("sdb", 8 * TB, 37),
        hdd("sdc", 8 * TB, 35),
        hdd("sdd", 8 * TB, 38),
      ],
      checkedAt: ago(12 * day),
      contents: [
        { label: "Jellyfin", bytes: 7.4 * TB, appId: `${home}/jellyfin` },
        { label: "Immich", bytes: 2.1 * TB, appId: `${home}/immich` },
        { label: "Nextcloud", bytes: 640 * GB, appId: `${home}/nextcloud` },
        { label: "Computer backups", bytes: 0.5 * TB },
        { label: "Photos", bytes: 0.4 * TB, shareId: `${home}/share Photos` },
        { label: "Snapshots", bytes: 400 * GB, kind: "snapshots" },
        {
          label: "Audiobookshelf",
          bytes: 310 * GB,
          appId: `${home}/audiobookshelf`,
        },
        { label: "Navidrome", bytes: 150 * GB, appId: `${home}/navidrome` },
      ],
    },
    {
      id: `${home}/fast`,
      machineId: home,
      name: "fast",
      mountPath: "/mnt/fast",
      condition: "degraded",
      problem: "Disk nvme1n1 in pool fast has failed",
      advice: "Replace the disk.",
      usage: { usedBytes: 0.72 * TB, totalBytes: 1.9 * TB },
      toleratesFailures: 0,
      disks: [
        ssd("nvme0n1", 44),
        { ...ssd("nvme1n1", 0), condition: "failed", temperatureC: undefined },
      ],
      checkedAt: ago(3 * day),
      contents: [
        {
          ...{ label: "home-assistant", bytes: 48 * GB, kind: "vms" as const },
          vmId: `${home}/home-assistant`,
        },
        {
          ...{ label: "windows-11", bytes: 210 * GB, kind: "vms" as const },
          vmId: `${home}/windows-11`,
        },
        { label: "Immich", bytes: 190 * GB, appId: `${home}/immich` },
        { label: "Syncthing", bytes: 170 * GB, appId: `${home}/syncthing` },
        {
          label: "Paperless-ngx",
          bytes: 62 * GB,
          appId: `${home}/paperless-ngx`,
        },
        { label: "Grafana", bytes: 31 * GB, appId: `${home}/grafana` },
        { label: "Media", bytes: 3.1 * GB, appId: `${home}/media` },
        { label: "Mealie", bytes: 2.4 * GB, appId: `${home}/mealie` },
      ].sort((a, b) => b.bytes - a.bytes),
    },
  ];
}

function alerts(): Alert[] {
  return [
    {
      id: "sample-apps/unhealthy/paperless-ngx",
      machineId: home,
      appId: `${home}/paperless-ngx`,
      source: "sample-apps",
      level: "warning",
      title: "Paperless-ngx isn't healthy",
      since: ago(47 * minute),
    },
  ];
}

function storageAlerts(): Alert[] {
  const source = `sample-storage:${home}`;
  return [
    {
      id: `${source}/disk/nvme1n1`,
      machineId: home,
      poolId: `${home}/fast`,
      source,
      level: "critical",
      title: "Home server · Disk nvme1n1 in pool fast has failed",
      since: ago(5 * hour),
    },
    ...folderAlerts(home, source),
  ];
}

/** What some automations of apps have done already. */
const lastRuns: Automation[] = [
  {
    ...{ id: `${cloud}/linkding/build`, name: "", running: false },
    lastRun: {
      ...{ startedAt: ago(2 * day + 4 * minute), at: ago(2 * day) },
      succeeded: true,
    },
  },
  {
    ...{ id: `${cloud}/caddy/build`, name: "", running: false },
    lastRun: {
      ...{ startedAt: ago(3 * day + 6 * minute), at: ago(3 * day) },
      succeeded: true,
    },
  },
  {
    id: `${home}/nextcloud/run.look-for-new-files`,
    ...{ name: "", running: false },
    lastRun: {
      ...{ startedAt: ago(9 * hour + 50_000), at: ago(9 * hour) },
      succeeded: true,
    },
  },
  {
    id: `${home}/paperless-ngx/run.export-the-documents`,
    ...{ name: "", running: false },
    lastRun: {
      ...{ startedAt: ago(7 * hour + 3000), at: ago(7 * hour) },
      ...{ succeeded: false, problem: failedRun },
    },
  },
];

/** Sources whose changes of the machine could lock somebody out, so they wait to be kept. */
export const canLockOut = (sourceId: string) => sourceId === `agent:${office}`;

function configSources(): ConfigSource[] {
  const shared = {
    commit: {
      id: "8f3c1d27b6a94e0f5d2c7b18a3e6f9014c5d7e82",
      message: "Give Jellyfin the graphics card and add Memos",
    },
    checkedAt: ago(4 * minute),
  };
  return [
    {
      id: `agent:${home}`,
      name: "Git for Home server",
      ...shared,
      changes: [
        ...machineChanges(),
        {
          id: "jellyfin",
          kind: "change",
          title: "Jellyfin on Home server",
          diff: `--- a/home/jellyfin/compose.yaml
+++ b/home/jellyfin/compose.yaml
@@ -1,9 +1,11 @@
 services:
   jellyfin:
-    image: jellyfin/jellyfin:10.11.4
+    image: jellyfin/jellyfin:10.11.5
     restart: unless-stopped
+    devices:
+      - /dev/dri:/dev/dri
     volumes:
       - /mnt/tank/apps/jellyfin:/config
       - /mnt/tank/media:/media:ro
`,
        },
      ],
    },
    {
      id: `agent:${office}`,
      name: "Git for Office server",
      ...shared,
      changes: debianChanges(),
    },
    {
      id: `agent:${cloud}`,
      name: "Git for Cloud server",
      ...shared,
      changes: [
        {
          id: "memos",
          kind: "add",
          title: "Memos on Cloud server",
          diff: `--- /dev/null
+++ b/cloud/memos/compose.yaml
@@ -0,0 +1,6 @@
+services:
+  memos:
+    image: neosmemo/memos:0.25.3
+    restart: unless-stopped
+    volumes:
+      - ./data:/var/opt/memos
`,
        },
        {
          id: "old-wiki",
          kind: "remove",
          title: "Old wiki on Cloud server",
          diff: `--- a/cloud/old-wiki/compose.yaml
+++ /dev/null
@@ -1,4 +0,0 @@
-services:
-  wiki:
-    image: requarks/wiki:2
-    restart: unless-stopped
`,
        },
      ],
    },
  ];
}
