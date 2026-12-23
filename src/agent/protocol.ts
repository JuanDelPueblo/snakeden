import {
  date,
  flag,
  list,
  nullable,
  number,
  object,
  oneOf,
  optional,
  type Shape,
  text,
  whole,
} from "./shape.ts";
import { plainVersion } from "./versions.ts";

/** Goes up when a den and a helper of different versions can't understand each other anymore. */
export const protocolVersion = 1;
/** Raise it with every change to the helper. Otherwise no machine gets the change. */
export const helperVersion = 2;

export const longestDelayMs = 60_000;

export const architectures = ["x64", "arm64"] as const;
export type Architecture = (typeof architectures)[number];

/** What a message may take at most. A stranger gets much less. */
export const largestMessage = 512 * 1024;
export const largestGreeting = 4 * 1024;

/** 32 bytes, such as a random number, a one-time key or the raw half of an Ed25519 key. */
const bytes32 = text(43, /^[\w-]{43}$/);
const signature = text(86, /^[\w-]{86}$/);
/** As the den makes it from a name. */
const machineId = text(100, /^[a-z0-9]+(-[a-z0-9]+)*$/);
/** Linux makes a new one with each start. */
const bootId = text(36, /^[0-9a-f-]{36}$/);
const id = text(64, /^[A-Za-z0-9][\w-]*$/);
const words = text(500);
const bytes = whole();

// The greeting. docs/machines.md explains the order.

const hello = object({
  type: oneOf("hello"),
  protocol: whole(1),
  nonce: bytes32,
});
const join = object({
  type: oneOf("join"),
  protocol: whole(1),
  key: bytes32,
  publicKey: bytes32,
  /**
   * The public half of the key that the machine made for Periphery: X25519, SPKI, base64. Missing when the
   * machine can't run apps.
   */
  peripheryKey: optional(text(100, /^[A-Za-z0-9+/]+=*$/)),
  nonce: bytes32,
  signature,
});
const connect = object({
  type: oneOf("connect"),
  protocol: whole(1),
  machineId,
  nonce: bytes32,
  /** Made anew by each process of the helper, so one that returns belongs to a copy of the machine. */
  run: bytes32,
  signature,
});
const welcome = object({
  type: oneOf("welcome"),
  machineId,
  denKey: bytes32,
  /** Where the den can be reached now. */
  url: text(300, /^https?:\/\/[a-z0-9.:[\]-]+$/i),
  signature,
});
const refused = object({ type: oneOf("refused"), problem: words });

export type Hello = ReturnType<typeof hello>;
export type Join = ReturnType<typeof join>;
export type Connect = ReturnType<typeof connect>;
export type Welcome = ReturnType<typeof welcome>;
export type Refused = ReturnType<typeof refused>;

export const parseHello = hello;
export const parseGreeting = (value: unknown): Join | Connect =>
  typeOf(value) === "join" ? join(value) : connect(value);
export const parseAnswer = (value: unknown): Welcome | Refused =>
  typeOf(value) === "refused" ? refused(value) : welcome(value);

// Requests. There is never one that carries a command, a path or an address.

const release = object({
  version: whole(1),
  architecture: oneOf(...architectures),
  sha256: text(64, /^[0-9a-f]{64}$/),
});
/** Describes a program of the helper. The signature is that of the release key. */
export type Release = ReturnType<typeof release>;
export const signedRelease = object({ release, signature });
export type SignedRelease = ReturnType<typeof signedRelease>;

const requests = {
  report: object({ kind: oneOf("report"), findUpdates: flag }),
  "install-updates": object({
    kind: oneOf("install-updates"),
    /** The `id` of the updates that the person saw. */
    seen: id,
  }),
  restart: object({ kind: oneOf("restart"), bootId }),
  "test-disk": object({
    kind: oneOf("test-disk"),
    /** The `id` of a disk in the last report. */
    disk: id,
    length: oneOf("short", "long"),
  }),
  "go-back": object({ kind: oneOf("go-back"), seen: id }),
  "update-helper": object({
    kind: oneOf("update-helper"),
    program: signedRelease,
  }),
  /** It names no version, so that the den can't choose one. The machine asks Komodo itself. */
  "update-periphery": object({ kind: oneOf("update-periphery") }),
  leave: object({ kind: oneOf("leave") }),
  // The request that updates Traefik and Komodo on a machine gets its place here.
};
export type RequestKind = keyof typeof requests;
export type Request = ReturnType<(typeof requests)[RequestKind]>;

export function parseRequest(value: unknown): Request {
  const kind = oneOf(...(Object.keys(requests) as RequestKind[]))(
    (value as { kind?: unknown } | null)?.kind,
  );
  return requests[kind](value);
}

// What the helper says.

/** One request that is being carried out. The helper keeps the last few on its disk. */
const job = object({
  /** The den's id of the request. */
  id,
  kind: oneOf(...(Object.keys(requests) as RequestKind[])),
  status: oneOf("running", "succeeded", "failed"),
  /** What it does now, for example "Installing 12 updates". */
  step: optional(text(100)),
  /** Why it failed and what to do, in a sentence for people. */
  problem: optional(words),
});
export type Job = ReturnType<typeof job>;

const selfTest = object({
  length: oneOf("short", "long", "other"),
  /** From 0 to 1, while it runs. */
  progress: optional(number(0, 1)),
  /** Missing while it runs or when it was cancelled. */
  passed: optional(flag),
  /** Missing when the disk only counts hours and doesn't say how many it has run. */
  at: optional(date),
});

const disk = object({
  /** Stays the same for the same disk, also when Linux gives it another name. */
  id,
  /** The name in Linux, for example "sda". */
  name: text(40, /^[\w!.-]+$/),
  model: optional(text(100)),
  serial: optional(text(100)),
  sizeBytes: bytes,
  kind: oneOf("hdd", "ssd", "unknown"),
  condition: oneOf("healthy", "failing", "unknown"),
  /** What is wrong with it, set when it's failing, for example "It has 12 damaged sectors." */
  problem: optional(words),
  temperatureC: optional(number(-50, 200)),
  /** The disk says itself that more is bad for it. */
  hottestC: optional(number(0, 200)),
  hoursOn: optional(whole()),
  /** Whether it can test itself. */
  canTest: optional(flag),
  /** The newest one, or the one that runs. */
  selfTest: optional(selfTest),
});
export type DiskReport = ReturnType<typeof disk>;

const usage = object({ usedBytes: bytes, totalBytes: bytes });
const fileSystem = object({
  /** Where it is mounted, for example "/". */
  path: text(300),
  usage,
  readOnly: optional(flag),
});
export type FileSystemReport = ReturnType<typeof fileSystem>;

/** `Pool` in types.ts, without what only the den knows. */
const pool = object({
  name: text(100),
  condition: oneOf("healthy", "degraded", "failed", "unknown"),
  problem: optional(words),
  advice: optional(words),
  usage,
  toleratesFailures: whole(0, 1000),
  disks: list(
    object({
      name: text(100),
      model: optional(text(100)),
      sizeBytes: bytes,
      kind: oneOf("hdd", "ssd", "unknown"),
      condition: oneOf("healthy", "failed", "unknown"),
      temperatureC: optional(number(-50, 200)),
    }),
    200,
  ),
  /** Null when it was never checked. */
  checkedAt: nullable(optional(date)),
  contents: list(object({ label: text(200), bytes }), 200),
});
export type PoolReport = ReturnType<typeof pool>;

const updates = object({
  /** Names exactly this list, so that nobody agrees to another one. */
  id,
  checkedAt: optional(date),
  /** Why the last look failed, in a sentence for people. */
  problem: optional(words),
  count: whole(0, 100_000),
  securityCount: whole(0, 100_000),
  /** The first of them, those for security first. For an image, the one entry is the image. */
  items: list(
    object({
      name: text(200),
      from: optional(text(100)),
      to: optional(text(100)),
      security: optional(flag),
    }),
    200,
  ),
});
export type UpdatesReport = ReturnType<typeof updates>;

export const parseReport = object({
  /** The clock of the machine. The den moves all other dates by the difference. */
  now: date,
  bootId,
  startedAt: date,
  helperVersion: whole(1),
  architecture: oneOf(...architectures),
  /** For example "Debian GNU/Linux 13 (trixie)". */
  system: text(100),
  /** Whether the system is made of packages, or is one image. */
  systemKind: oneOf("packages", "image"),
  disks: list(disk, 200),
  fileSystems: list(fileSystem, 200),
  pools: list(pool, 50),
  updates: optional(updates),
  /** The version of the Periphery that the helper has started. Missing when there is none. */
  periphery: optional(text(20, plainVersion)),
  /** Set when the machine needs a restart, with the moment since when. */
  restartNeededSince: optional(date),
  /** The system before the last update, when the machine can go back to it. */
  previous: optional(object({ id, name: text(200) })),
  /** Newest last. */
  jobs: list(job, 20),
});
export type Report = ReturnType<typeof parseReport>;

const helperMessages = {
  report: object({ type: oneOf("report"), report: parseReport }),
  job: object({ type: oneOf("job"), job }),
  /** Every 20 seconds, so that a request can be told from one that was held back on the way. */
  alive: object({ type: oneOf("alive") }),
};
export type HelperMessage = ReturnType<
  (typeof helperMessages)[keyof typeof helperMessages]
>;
export function parseHelperMessage(value: unknown): HelperMessage {
  const type = oneOf("report", "job", "alive")(typeOf(value));
  return helperMessages[type](value);
}

/**
 * What Periphery needs to connect to Komodo. The den sends it once, right after a machine has joined.
 */
export const parseKomodoAccess: Shape<KomodoAccess> = object({
  /** Where Core can be reached from the machine. */
  coreUrl: text(300, /^https?:\/\/[^/\s]+(\/[\w./-]*)?$/),
  /** The version of Periphery, which is that of Core. */
  version: text(40, /^\d+\.\d+\.\d+(-[\w.]+)?$/),
  /** The name of the server in Komodo. */
  server: machineId,
  /** Core's public key, so that Periphery accepts no other Core. */
  corePublicKey: text(100, /^[A-Za-z0-9+/]+=*$/),
});
export type KomodoAccess = {
  coreUrl: string;
  version: string;
  server: string;
  corePublicKey: string;
};

const denMessages = {
  request: object({
    type: oneOf("request"),
    id,
    /**
     * The number of the last sealed message that the den had received. The helper refuses the request when
     * it sent the one after that more than `longestDelayMs` ago.
     */
    after: whole(),
    request: parseRequest as Shape<Request>,
  }),
  /** The den has read everything until here, so the line works. */
  heard: object({ type: oneOf("heard") }),
  /** Only while a machine joins. Without `access`, `problem` says why apps can't run there. */
  joined: object({
    type: oneOf("joined"),
    name: text(100),
    access: optional(parseKomodoAccess),
    problem: optional(words),
  }),
};
export type DenMessage = ReturnType<
  (typeof denMessages)[keyof typeof denMessages]
>;
export function parseDenMessage(value: unknown): DenMessage {
  const type = oneOf("request", "heard", "joined")(typeOf(value));
  return denMessages[type](value);
}

function typeOf(value: unknown): unknown {
  return (value as { type?: unknown } | null)?.type;
}
