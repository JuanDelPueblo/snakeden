import { contentId } from "../../core/content-id.ts";
import type { ProposedUpdate, Undeployed } from "../../core/drivers.ts";
import type { SampleKind } from "../../core/settings.ts";
import type {
  Alert,
  App,
  AppAction,
  AppLink,
  AppService,
  Automation,
  Bookmark,
  ConfigSource,
  Machine,
  MachineSystem,
  Pool,
  RunState,
  SystemUpdates,
  Vm,
} from "../../core/types.ts";
import { type Folder, makeFolder } from "./data.ts";
import {
  composeFilesOf,
  declarationFor,
  declarationOf,
  fileOf,
} from "./files.ts";

/** Everything that the pretend homelab holds. The drivers change it in place. */
export type Homelab = {
  machines: Machine[];
  /** What the machines that say more about themselves say, by the id of the machine. */
  systems: Map<string, SampleSystem>;
  apps: App[];
  bookmarks: Bookmark[];
  vms: Vm[];
  pools: Pool[];
  alerts: Alert[];
  storageAlerts: Alert[];
  automations: Automation[];
  configSources: ConfigSource[];
  /** Versions that were proposed in Git, with their release notes. */
  proposals: Proposal[];
  /** What Git has for an app and nobody has installed yet, by the id of the app. */
  undeployed: Map<string, Undeployed>;
  /** Every file in Git, with its text. */
  git: Map<string, string>;
  /** The ids of all commits, the newest last. */
  commits: string[];
  /** The Compose files of each app. */
  files: Map<string, string[]>;
  /** The commit that each app was last started from. */
  runs: Map<string, string>;
  /** The apps whose containers were removed. */
  down: Set<string>;
  /** Accepted versions that an app runs. Git can go back from them. */
  arrived: Proposal[];
  /** The stored passwords. Nothing here needs their values. */
  secrets: Map<string, { mark: string }>;
  /** The folders with the data of apps. */
  folders: Folder[];
  /** Tells the storage system of the home server to look at its pools again. */
  dataChanged: () => void;
  /** The proposals that the den has heard of. An app offers to update only then. */
  reported: Proposal[];
  /** Tells the apps that these are others now. */
  proposalsChanged: () => void;
};
export type SampleSystem = {
  system: MachineSystem;
  alerts: Alert[];
  /** The version that runs, on a machine with a system image. */
  version?: { id: string; name: string };
};
export type Proposal = { update: ProposedUpdate; notes?: string };

const GB = 1e9;
const TB = 1e12;
const GiB = 2 ** 30;
const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;

export const home = "home-server";
const cloud = "cloud-server";
const workshop = "workshop-server";
const backup = "backup-server";
const garage = "garage-server";

/** This one ignores every request to shut down. */
export const stubbornVm = "Old accounting";

/** It came with an update that went wrong. */
export const paperless = "ghcr.io/paperless-ngx/paperless-ngx:2.20.3";

/** What the folders of the apps hold, in GB. Films, photos and the like are somewhere else. */
const dataSizes: Record<string, number> = {
  [`${home}/jellyfin`]: 4.1,
  [`${home}/immich`]: 190,
  [`${home}/nextcloud`]: 640,
  [`${home}/syncthing`]: 170,
  [`${home}/paperless-ngx`]: 62,
  [`${home}/grafana`]: 31,
  [`${home}/media`]: 3.1,
  [`${home}/mealie`]: 2.4,
  [`${cloud}/forgejo`]: 6.3,
};

const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

export const firstCommit = contentId("The first commit");

export function buildHomelab(kind: SampleKind): Homelab {
  const allApps = kind === "empty" ? [] : apps();
  const composeFiles = allApps.map(
    (app) => [app.id, composeFilesOf(app)] as const,
  );
  const git = new Map(
    composeFiles.flatMap(([id, files]) => [
      ...files,
      [declarationOf(id), declarationFor(id, {})],
    ]),
  );
  const install = {
    git,
    commits: [firstCommit],
    files: new Map(
      composeFiles.map(([id, files]) => [id, files.map(([file]) => file)]),
    ),
    runs: new Map(allApps.map(({ id }) => [id, firstCommit])),
    down: new Set<string>(),
    arrived: [],
    secrets: new Map(),
    folders: allApps
      .filter(({ machineId }) => machineId !== workshop)
      .map(({ id, machineId }) =>
        makeFolder(machineId, id.split("/")[1]!, (dataSizes[id] ?? 0.2) * GB),
      ),
    dataChanged: () => {},
    reported: [],
    proposalsChanged: () => {},
  } satisfies Partial<Homelab>;
  if (kind === "empty") {
    return {
      ...install,
      machines: machines().filter(({ id }) => id === home),
      systems: new Map(),
      apps: [],
      bookmarks: [],
      vms: [],
      pools: [],
      alerts: [],
      storageAlerts: [],
      automations: [],
      configSources: [],
      proposals: [],
      undeployed: new Map(),
    };
  }
  const homelab: Homelab = {
    ...install,
    machines: machines(),
    systems: new Map([
      [cloud, cloudSystem()],
      [garage, garageSystem()],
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
    vms: vms(),
    pools: pools(),
    alerts: alerts(),
    storageAlerts: storageAlerts(),
    automations: automations(),
    configSources: configSources(),
    proposals: proposals(),
    undeployed: new Map([[nextcloud, memoryChange(git)]]),
  };
  return kind === "calm" ? calm(homelab) : homelab;
}

/** The same homelab on a day without a single problem. */
function calm(homelab: Homelab): Homelab {
  for (const machine of homelab.machines) {
    machine.online = true;
  }
  for (const { system, alerts } of homelab.systems.values()) {
    alerts.length = 0;
    delete system.restartNeededSince;
    delete system.helperUpdate;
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
    system.updates = {
      ...system.updates!,
      problem: undefined,
      count: 0,
      securityCount: 0,
      items: [],
    };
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

/** This version never gets healthy, so that someone can go back from it. */
const brokenImage = "ghcr.io/immich-app/immich-server:v2.5.0";

/** Paperless-ngx only works again after a stop, or with the version before. */
export const startsBadly = (app: App, action: AppAction): boolean =>
  app.services.some(
    ({ image }) =>
      image === brokenImage ||
      (image === paperless && action !== "start" && action !== "stop"),
  );

/** The way to all other apps leads through this one, so nothing here may stop or remove it. */
export const isNeededApp = ({ name }: App): boolean => name === "Caddy";

/** What an app offers depends on its state, and on whether SnakeDen itself needs it. */
export function withActions(app: App, proposals: Proposal[]): App {
  const isNeeded = isNeededApp(app);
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
      (action) => !isNeeded || action !== "stop",
    ),
    // Nothing can be removed from a machine that is off.
    ...(!isNeeded && app.machineId !== workshop && { removable: true }),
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
      capabilities: ["apps", "installs"],
      cpuUse: 0.18,
      memory: { usedBytes: 21 * GiB, totalBytes: 32 * GiB },
      disks: [
        { name: "Disk", usage: { usedBytes: 182 * GB, totalBytes: 500 * GB } },
      ],
      startedAt: ago(41 * day),
    },
    {
      id: cloud,
      name: "Cloud server",
      online: true,
      capabilities: ["apps", "installs"],
      cpuUse: 0.07,
      memory: { usedBytes: 2.3 * GiB, totalBytes: 4 * GiB },
      disks: [
        { name: "Disk", usage: { usedBytes: 31 * GB, totalBytes: 80 * GB } },
      ],
      startedAt: ago(9 * day),
    },
    {
      id: workshop,
      name: "Workshop server",
      online: false,
      capabilities: ["apps"],
      cpuUse: 0.03,
      memory: { usedBytes: 1.2 * GiB, totalBytes: 8 * GiB },
      disks: [
        { name: "Disk", usage: { usedBytes: 21 * GB, totalBytes: 120 * GB } },
      ],
      startedAt: ago(12 * day),
    },
    {
      id: backup,
      name: "Backup server",
      online: true,
      canGetHelper: true,
      capabilities: ["apps"],
      cpuUse: 0.04,
      memory: { usedBytes: 0.9 * GiB, totalBytes: 4 * GiB },
      disks: [
        { name: "Disk", usage: { usedBytes: 640 * GB, totalBytes: 2 * TB } },
      ],
      startedAt: ago(63 * day),
    },
    {
      id: garage,
      name: "Garage server",
      online: true,
      joined: true,
      capabilities: ["apps"],
      cpuUse: 0.31,
      memory: { usedBytes: 6.1 * GiB, totalBytes: 16 * GiB },
      disks: [
        { name: "Disk", usage: { usedBytes: 41 * GB, totalBytes: 250 * GB } },
      ],
      startedAt: ago(18 * day),
    },
  ];
}

/** A rented machine: its disk says little, and its updates have been waiting. */
function cloudSystem(): SampleSystem {
  const items: SystemUpdates["items"] = [
    ["linux-image-amd64", "6.12.57-1", "6.12.63-1", true],
    ["openssl", "3.5.4-1~deb13u1", "3.5.4-1~deb13u2", true],
    ["libssl3t64", "3.5.4-1~deb13u1", "3.5.4-1~deb13u2", true],
    ["base-files", "13.8+deb13u2", "13.8+deb13u3"],
    ["containerd.io", "2.2.0-2~debian.13~trixie", "2.2.1-1~debian.13~trixie"],
    ["curl", "8.14.1-2+deb13u2", "8.14.1-2+deb13u3"],
    ["docker-ce", "5:29.1.2-1", "5:29.1.3-1"],
    ["docker-ce-cli", "5:29.1.2-1", "5:29.1.3-1"],
    ["docker-compose-plugin", "5.0.0-1", "5.0.1-1"],
    ["libcurl4t64", "8.14.1-2+deb13u2", "8.14.1-2+deb13u3"],
    ["libsystemd0", "257.9-1~deb13u1", "257.10-1~deb13u1"],
    ["systemd", "257.9-1~deb13u1", "257.10-1~deb13u1"],
    ["systemd-sysv", "257.9-1~deb13u1", "257.10-1~deb13u1"],
    ["tzdata", "2026b-0+deb13u1", "2026c-0+deb13u1"],
  ].map(([name, from, to, security]) => ({
    name: String(name),
    from: String(from),
    to: String(to),
    ...(security && { security: true }),
  }));
  return {
    alerts: [
      {
        id: `sample-system:${cloud}/restart`,
        machineId: cloud,
        source: `sample-system:${cloud}`,
        level: "warning",
        title: "Cloud server needs a restart",
        text: "Some updates only take effect after that.",
        since: ago(8 * day),
      },
    ],
    system: {
      name: "Debian GNU/Linux 13 (trixie)",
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
        { path: "/", usage: { usedBytes: 31 * GB, totalBytes: 80 * GB } },
      ],
      updates: {
        id: "cloud-14",
        checkedAt: ago(3 * hour),
        count: items.length,
        securityCount: 3,
        items,
      },
      restartNeededSince: ago(8 * day),
      helperUpdate: true,
    },
  };
}

/** An old machine full of disks, whose system is one image. It joined by itself. */
function garageSystem(): SampleSystem {
  const source = `sample-system:${garage}`;
  const alert = (
    id: string,
    level: Alert["level"],
    title: string,
    text: string,
    since: number,
    diskId?: string,
  ): Alert => ({
    id: `${source}/${id}`,
    machineId: garage,
    source,
    isAboutStorage: true,
    diskId,
    level,
    title,
    text,
    since: ago(since),
  });
  const version = { id: "2026-12-04", name: "2026-12-04" };
  return {
    version,
    alerts: [
      alert(
        "failing/garage-1",
        "critical",
        "Disk sda in Garage server is failing",
        "It has 12 damaged sectors. Copy its data and replace it.",
        2 * day,
        "garage-1",
      ),
      alert(
        "hot/garage-2",
        "warning",
        "Disk sdb in Garage server is too hot",
        "Make sure that the fans run and air gets to it.",
        3 * day,
        "garage-2",
      ),
      alert(
        "full//srv/backups",
        "warning",
        "/srv/backups on Garage server is almost full",
        "Delete what you don't need there.",
        4 * day,
      ),
    ],
    system: {
      name: "AlmaLinux 10.3",
      isImage: true,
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
          problem: "It has 12 damaged sectors.",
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
        { path: "/", usage: { usedBytes: 41 * GB, totalBytes: 250 * GB } },
        {
          path: "/srv/backups",
          usage: { usedBytes: 3.96 * TB, totalBytes: 4 * TB },
          level: "warning",
        },
        {
          path: "/srv/recordings",
          usage: { usedBytes: 5.1 * TB, totalBytes: 8 * TB },
        },
      ],
      updates: {
        id: "garage-image-18",
        checkedAt: ago(31 * hour),
        problem:
          "Garage server couldn't reach the place where its updates come from. Check its internet connection.",
        count: 1,
        securityCount: 0,
        items: [{ name: "server-os", from: version.name, to: "2026-12-18" }],
      },
      previous: { id: "2026-11-20", name: "2026-11-20" },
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
        web: paperless,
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
      { caddy: "caddy:2.10-alpine" },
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
  ];
}

const nextcloud = `${home}/nextcloud`;

const memoryChange = (git: Homelab["git"]): Undeployed => ({
  id: "memory",
  files: [
    {
      path: `${nextcloud}/compose.yaml`,
      url: `https://github.com/example/homelab/blob/main/${nextcloud}/compose.yaml`,
      diff: `@@ -2,5 +2,5 @@
   image: nextcloud:32-apache
   restart: unless-stopped
   environment:
-    PHP_MEMORY_LIMIT: 512M
+    PHP_MEMORY_LIMIT: 1024M
     TRUSTED_PROXIES: 192.0.2.0/24`,
    },
  ],
  contents: {
    [fileOf(nextcloud)]: contentId(git.get(fileOf(nextcloud))!),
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
        url: `https://github.com/example/homelab/pull/${number}`,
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
      { problem: "One of its checks failed. Look at it before you go on." },
    ),
    propose(
      44,
      `${home}/immich`,
      {
        server: brokenImage,
        "machine-learning": "ghcr.io/immich-app/immich-machine-learning:v2.5.0",
      },
      ["v2.4.1", "v2.5.0"],
      {
        notes: `v2.5.0

- Albums can be sorted by hand
- The map loads faster with many photos`,
      },
    ),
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
  });
  return [
    vm("Home Assistant", "running", 2, 4, true),
    vm("Windows 11", "stopped", 4, 8, false),
    vm("Debian test", "stopped", 2, 2, false),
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
  return { ...vm, actions };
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
        { label: "Computer backups", bytes: 1.3 * TB },
        { label: "Nextcloud", bytes: 640 * GB, appId: `${home}/nextcloud` },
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
        { label: "Home Assistant", bytes: 48 * GB },
        { label: "Windows 11", bytes: 210 * GB },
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
      id: "sample-apps/offline/workshop-server",
      machineId: workshop,
      offline: true,
      source: "sample-apps",
      level: "critical",
      title: "Workshop server is offline",
      since: ago(26 * hour),
    },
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
      title: "Disk nvme1n1 in pool fast has failed",
      text: "Replace the disk.",
      since: ago(5 * hour),
    },
    {
      id: `${source}/update`,
      machineId: home,
      source,
      level: "info",
      title: "A system update is ready for Home server",
      since: ago(4 * day),
    },
  ];
}

export const cleanUpProblem = "Workshop server is offline.";

function automations(): Automation[] {
  const nextAt = (hours: number) => {
    const next = new Date();
    next.setHours(hours, 0, 0, 0);
    if (next.getTime() < Date.now()) next.setDate(next.getDate() + 1);
    return next.toISOString();
  };
  const nextSunday = new Date(nextAt(5));
  nextSunday.setDate(nextSunday.getDate() + ((7 - nextSunday.getDay()) % 7));
  return [
    {
      id: "back-up-to-cloud",
      name: "Back up to the cloud",
      description: "Copies photos, files and app data to another place.",
      running: false,
      schedule: "Every day at 03:00",
      nextRunAt: nextAt(3),
      lastRun: { at: ago(8 * hour), succeeded: true },
    },
    {
      id: "update-all-apps",
      name: "Update all apps",
      description: "Installs every update that is available.",
      disruptive: true,
      running: false,
      schedule: "Every Sunday at 05:00",
      nextRunAt: nextSunday.toISOString(),
      lastRun: { at: ago(3 * day), succeeded: true },
    },
    {
      id: "clean-up-images",
      name: "Clean up old images",
      description: "Deletes downloads that no app uses anymore.",
      disruptive: true,
      running: false,
      schedule: "Every day at 04:00",
      nextRunAt: nextAt(4),
      lastRun: { at: ago(7 * hour), succeeded: false, problem: cleanUpProblem },
    },
    {
      id: "test-restore",
      name: "Test the backup",
      description: "Restores a few files and compares them.",
      running: false,
    },
  ];
}

function configSources(): ConfigSource[] {
  return [
    {
      id: "homelab-config",
      name: "homelab-config",
      commit: {
        id: "8f3c1d27b6a94e0f5d2c7b18a3e6f9014c5d7e82",
        message: "Give Jellyfin the graphics card and add Memos",
      },
      checkedAt: ago(4 * minute),
      changes: [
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
