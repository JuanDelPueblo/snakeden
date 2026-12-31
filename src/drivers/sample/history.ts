import type { Database } from "bun:sqlite";
import { createECDH, randomBytes } from "node:crypto";
import type { SampleKind } from "../../core/settings.ts";
import type { Operation, OperationStep, TargetKind } from "../../core/types.ts";

type Past = {
  title: string;
  kind: TargetKind;
  id: string;
  name: string;
  steps: string[];
  seconds: number;
  problem?: string;
  /** Debian has done it by itself. */
  packages?: Operation["packages"];
};

const minute = 60_000;
const hour = 60 * minute;

const app = (
  verb: string,
  name: string,
  machine: string,
  seconds: number,
  problem?: string,
): Past => ({
  title: `${verb} ${name}`,
  kind: "app",
  id: `${machine}/${name.toLowerCase().replaceAll(" ", "-")}`,
  name,
  steps: {
    Restart: [
      "Stopping the app",
      "Starting the app",
      "Waiting until it's healthy",
    ],
    Stop: ["Stopping the app"],
    Start: ["Starting the app", "Waiting until it's healthy"],
  }[verb] ?? [
    "Downloading the new version",
    "Stopping the app",
    "Starting the app",
    "Waiting until it's healthy",
  ],
  seconds,
  problem,
});

/** From the newest to the oldest. The list repeats until the history is long enough. */
const past: Past[] = [
  app(
    "Restart",
    "Paperless-ngx",
    "home-server",
    34,
    "Paperless-ngx started, but it can't reach its database. Look at its logs, then stop it and start it again.",
  ),
  app("Update", "Immich", "home-server", 142),
  app("Restart", "Jellyfin", "home-server", 9),
  {
    title: "Run Save the database in Immich",
    kind: "automation",
    id: "home-server/immich/run.save-the-database",
    name: "Save the database in Immich",
    steps: ["Getting ready", "Save the database"],
    seconds: 3725,
  },
  app("Stop", "Mealie", "home-server", 4),
  {
    title: "Apply changes from Git for Home server",
    kind: "config",
    id: "agent:home-server",
    name: "Git for Home server",
    steps: [
      "Reading the newest config",
      "Changing Grafana on Home server",
      "Adding Mealie on Home server",
    ],
    seconds: 41,
  },
  app("Update", "Vaultwarden", "cloud-server", 27),
  {
    title: "Install updates on Cloud server",
    kind: "machine",
    id: "cloud-server",
    name: "Cloud server",
    steps: [],
    seconds: 16,
    packages: {
      changed: [
        { name: "linux-image-amd64", from: "6.12.73-1", to: "6.12.74-2" },
        { name: "sudo", from: "1.9.16p2-3", to: "1.9.16p2-3+deb13u1" },
        { name: "linux-image-6.12.74+deb13-amd64", to: "6.12.74-2" },
        { name: "linux-image-6.12.69+deb13-amd64", from: "6.12.69-1" },
      ],
      count: 4,
    },
  },
  {
    title: "Restart Home Assistant",
    kind: "vm",
    id: "home-server/home-assistant",
    name: "Home Assistant",
    steps: ["Shutting down", "Starting"],
    seconds: 64,
  },
  app(
    "Update",
    "Nextcloud",
    "home-server",
    18,
    "Couldn't download the new version of Nextcloud. Check the internet connection of Home server, then update it again.",
  ),
  app("Start", "Navidrome", "home-server", 6),
];

const count = 70;

/**
 * Browsers that get notifications. Nothing answers at their addresses. The second one is paused, so
 * the den doesn't even try.
 */
export function writeDevices(database: Database): void {
  const { known } = database
    .query<{ known: number }, []>("SELECT count(*) AS known FROM push_devices")
    .get()!;
  if (known > 0) return;
  // Made up once, and only good for encrypting messages that nobody can read.
  const keys = {
    p256dh: createECDH("prime256v1").generateKeys("base64url"),
    auth: randomBytes(16).toString("base64url"),
  };
  const insert = database.query(
    `INSERT INTO push_devices (id, name, push, subscription, created_at, problem)
    VALUES ($id, $name, $push, $subscription, $at, $problem)`,
  );
  const devices = [
    { name: "Chrome on Android", days: 84, push: 1, problem: null },
    {
      name: "Kitchen tablet",
      days: 200,
      push: 0,
      problem: "The last notification didn't get through in time.",
    },
  ];
  for (const { name, days, push, problem } of devices) {
    const id = name.toLowerCase().replaceAll(" ", "-");
    insert.run({
      id,
      name,
      push,
      problem,
      subscription: JSON.stringify({
        endpoint: `https://push.example.com/${id}`,
        keys,
      }),
      at: Date.now() - days * 24 * hour,
    });
  }
}

/** Gives a new pretend homelab a past, so that lists of what happened aren't empty. */
export function writeHistory(database: Database, kind: SampleKind): void {
  const events = kind === "calm" ? past.filter((one) => !one.problem) : past;
  const { known } = database
    .query<{ known: number }, []>("SELECT count(*) AS known FROM operations")
    .get()!;
  if (known > 0) return;

  const insert = database.query(
    `INSERT INTO operations (id, target_kind, target_id, status, operation)
    VALUES ($id, $kind, $targetId, $status, $operation)`,
  );
  let at = Date.now() - 50 * minute;
  for (let i = 0; i < count; i++) {
    const one = events[i % events.length]!;
    // Uneven steps, so that some days have much and others little.
    at -= (1 + ((i * 7) % 11)) * hour;
    // Nothing comes after the step that failed.
    const failed = one.problem?.includes("download") ? 0 : one.steps.length - 1;
    const steps = (
      one.problem ? one.steps.slice(0, failed + 1) : one.steps
    ).map((title, index): OperationStep => ({
      title,
      status: one.problem && index === failed ? "failed" : "succeeded",
    }));
    const operation: Operation = {
      id: Bun.randomUUIDv7("hex", at),
      action: one.packages
        ? "install-updates"
        : one.title.split(" ")[0]!.toLowerCase(),
      ...(one.packages && { packages: one.packages, automatic: true }),
      title: one.title,
      target: { kind: one.kind, id: one.id, name: one.name },
      status: one.problem ? "failed" : "succeeded",
      steps,
      startedAt: new Date(at).toISOString(),
      finishedAt: new Date(at + one.seconds * 1000).toISOString(),
      problem: one.problem,
    };
    insert.run({
      id: operation.id,
      kind: one.kind,
      targetId: one.id,
      status: operation.status,
      operation: JSON.stringify(operation),
    });
  }
}

/** Keeps a name that someone has saved. */
export function writeName(database: Database): void {
  database.run("INSERT OR IGNORE INTO preferences VALUES ('name', 'Alex')");
}
