import {
  backupEntries,
  backupId,
  backupsState,
  datasetName,
  inside,
  item,
  listedBackups,
  listedVmCopies,
  targetName,
  vmCopyGuid,
  vmCopySnapshot,
} from "./backup-shapes.ts";
import {
  date,
  exactly,
  flag,
  lines,
  list,
  nullable,
  number,
  object,
  oneOf,
  optional,
  type Shape,
  ShapeError,
  text,
  whole,
} from "./shape.ts";

/** Goes up when a den and an agent of different versions can't understand each other anymore. */
export const protocolVersion = 1;
/** The den at home is updated after the main one, so for a while an agent has one of each version. */
export const oldestProtocol = 1;
/** What two of these versions speak with each other. Undefined when they can't. */
export function sharedProtocol(other: number): number | undefined {
  const lower = Math.min(other, protocolVersion);
  return lower >= oldestProtocol ? lower : undefined;
}
/**
 * Goes up with every image of the den, because `scripts/build-agent.ts` puts the number of the build in
 * here. From the sources, it's 1.
 */
export const agentVersion = Number(process.env.AGENT_VERSION ?? 1);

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
/** One spelling for what the rules of machine.toml call a name. */
const vmName = text(40, /^[a-z0-9]+(-[a-z0-9]+)*$/);
const words = text(500);
const macAddress = text(17, /^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/);
const ipAddress = text(100, /^[0-9a-f.:]+$/i);
const bytes = whole();
/** The folder of an app in the config repo. */
const appName = text(40, /^[a-z0-9]+(-[a-z0-9]+)*$/);
const commit = text(64, /^[0-9a-f]{40}([0-9a-f]{24})?$/);
const service = text(100, /^[A-Za-z0-9][\w.-]*$/);
const oneOfTrue: Shape<true> = (value) => {
  if (!flag(value)) throw new ShapeError("Expected true.");
  return true;
};

const repoAddress = /^https:\/\/[\w.-]+(:\d+)?\/[\w./~-]+$/;
export const isRepoAddress = (url: string) => repoAddress.test(url);

// The greeting. docs/machines.md explains the order.

const denUrl = text(300, /^https?:\/\/[a-z0-9.:[\]-]+$/i);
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
  nonce: bytes32,
  signature,
});
const connect = object({
  type: oneOf("connect"),
  protocol: whole(1),
  machineId,
  nonce: bytes32,
  /** Made anew by each process of the agent, so one that returns belongs to a copy of the machine. */
  run: bytes32,
  signature,
});
const welcome = object({
  type: oneOf("welcome"),
  machineId,
  denKey: bytes32,
  /** Where the den can be reached now. */
  url: denUrl,
  signature,
});
const refused = object({ type: oneOf("refused"), problem: words });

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

/** A day, such as "20261222", or "20261222.1" for another one on that day. */
const systemVersion = text(12, /^20\d{6}(\.\d{1,3})?$/);

const release = object({
  version: whole(1),
  architecture: oneOf(...architectures),
  sha256: text(64, /^[0-9a-f]{64}$/),
});
/** Describes a program of the agent. The signature is that of the release key. */
export type Release = ReturnType<typeof release>;
export const signedRelease = object({ release, signature });
export type SignedRelease = ReturnType<typeof signedRelease>;

/** The disk of a VM, such as "tank/vms/dev". */
const volume = text(300, /^[a-z][\w.-]*(\/[\w.-]+)+$/i);
const savedState = text(20, /^\d{8}T\d{6}Z$/);
const consoleSize = { columns: whole(1, 1000), rows: whole(1, 1000) };
/** In Base64, because a letter can come in two halves. */
const consoleBytes = text(128 * 1024, /^[A-Za-z0-9+/]*={0,2}$/);

const requests = {
  report: object({ kind: oneOf("report"), findUpdates: flag }),
  "install-update": object({
    kind: oneOf("install-update"),
    /** The `id` of the version that the person saw. */
    seen: id,
  }),
  /** Gets it onto the disk, and changes nothing else. */
  "download-update": object({ kind: oneOf("download-update"), seen: id }),
  /** Removes old states and images of apps. The machine does it by itself when its disk gets full. */
  "make-space": object({ kind: oneOf("make-space") }),
  /** Goes to an older version of the system, one that the machine has listed, and pauses updates. */
  "switch-system": object({
    kind: oneOf("switch-system"),
    version: systemVersion,
  }),
  "resume-updates": object({ kind: oneOf("resume-updates") }),
  /** Answered with `file-change`. */
  "show-file": object({
    kind: oneOf("show-file"),
    /** The `id` of a file in the last report. */
    file: id,
  }),
  restart: object({ kind: oneOf("restart"), bootId }),
  "test-disk": object({
    kind: oneOf("test-disk"),
    /** The `id` of a disk in the last report. */
    disk: id,
    length: oneOf("short", "long"),
  }),
  "go-back": object({ kind: oneOf("go-back"), seen: id }),
  "update-agent": object({
    kind: oneOf("update-agent"),
    program: signedRelease,
  }),
  leave: object({ kind: oneOf("leave") }),

  /** Looks at what Git has now. */
  "check-apps": object({
    kind: oneOf("check-apps"),
    /** Somebody asks how the machine is right now, so its last look doesn't count any more. */
    looksAtMachine: optional(flag),
  }),
  /** Asks the registries for newer versions of its apps. */
  "find-newer": object({ kind: oneOf("find-newer") }),
  /** Installs what Git has for an app at a commit of the main branch. */
  deploy: object({
    kind: oneOf("deploy"),
    app: appName,
    commit,
    /** The `id` of the changes that the person agreed to. */
    seen: optional(id),
    /** Nobody has asked for it, so a version that has failed here before is refused. */
    byItself: optional(flag),
  }),
  "app-action": object({
    kind: oneOf("app-action"),
    app: appName,
    action: oneOf("start", "stop", "restart"),
  }),
  "undo-app": object({
    kind: oneOf("undo-app"),
    app: appName,
    /** The `id` of a snapshot in the last report. */
    snapshot: id,
    /** `deployed.folder`, which names what runs now. */
    seen: id,
  }),
  "remove-app": object({
    kind: oneOf("remove-app"),
    app: appName,
    data: oneOf("keep", "delete"),
    seen: id,
  }),
  "run-job": object({
    ...{ kind: oneOf("run-job"), app: appName, job: service },
    /** The machine itself wants it, because of its clock or a new version. */
    byItself: optional(flag),
  }),
  /** Ends it early. It succeeds when it's over. */
  "stop-job": object({ kind: oneOf("stop-job"), app: appName, job: service }),
  /** What the run of now has said, or else the last one. Answered with `job-log`. */
  "read-job-log": object({
    ...{ kind: oneOf("read-job-log"), app: appName, job: service },
  }),

  /** Makes the machine what its machine.toml on the main branch says. */
  "apply-machine": object({
    kind: oneOf("apply-machine"),
    /** The `id` of the differences that the person agreed to. */
    seen: id,
  }),
  /** Keeps the changes that the machine undoes otherwise. */
  "keep-machine": object({ kind: oneOf("keep-machine") }),
  "control-vm": object({
    kind: oneOf("control-vm"),
    vm: vmName,
    action: oneOf("start", "stop", "restart"),
  }),
  /** Saves how the disk of a VM is now. */
  "save-vm": object({ kind: oneOf("save-vm"), vm: vmName }),
  /** Saves it too, and then makes it what it was at one of the states that the machine has named. */
  "undo-vm": object({ kind: oneOf("undo-vm"), vm: vmName, state: savedState }),
  "delete-vm-state": object({
    ...{ kind: oneOf("delete-vm-state"), vm: vmName, state: savedState },
  }),
  /**
   * Deletes a VM that machine.toml doesn't have any more. Its disk goes only when `disk` names it, which the
   * person has read before. The machine refuses any other than the last one that this VM had.
   */
  "delete-vm": object({
    ...{ kind: oneOf("delete-vm"), vm: vmName, disk: optional(volume) },
  }),
  /** What there is on the pools. Answered with `places`. */
  "find-places": object({ kind: oneOf("find-places") }),
  /**
   * Opens the text console of a VM. Answered with `console` messages until `close-console`, or until
   * `console-end`.
   */
  "open-console": object({
    ...{ kind: oneOf("open-console"), vm: vmName, ...consoleSize },
  }),
  /** Pi-hole lets everything through for five minutes, or stops doing that. */
  "pause-blocking": object({ kind: oneOf("pause-blocking"), pause: flag }),
  /** Answered with `log` messages until `stop-logs`, or until `log-end`. */
  "follow-logs": object({
    kind: oneOf("follow-logs"),
    app: appName,
    service: optional(service),
    lines: whole(1, 5000),
  }),
  /**
   * Encrypts values into the file with the secrets of an app, as it is at a commit. Answered with
   * `sealed`. The values are in no record and no log.
   */
  "seal-secrets": object({
    kind: oneOf("seal-secrets"),
    /** Without one, it's the file with the secrets of the machine itself. */
    app: optional(appName),
    commit,
    values: list(
      object({
        name: text(100, /^[A-Za-z_]\w*$/),
        value: exactly(32 * 1024),
      }),
      20,
    ),
  }),

  /** Copies everything that goes to a target of machine.toml. */
  "back-up": object({ kind: oneOf("back-up"), target: targetName }),
  /** Ends whatever runs for a target. */
  "stop-backup": object({ kind: oneOf("stop-backup"), target: targetName }),
  "check-backups": object({ kind: oneOf("check-backups"), target: targetName }),
  "repair-backups": object({
    kind: oneOf("repair-backups"),
    target: targetName,
  }),
  "test-restore": object({ kind: oneOf("test-restore"), target: targetName }),
  /** Only those that an alert has named, because their date can't be right. */
  "remove-future-backups": object({
    kind: oneOf("remove-future-backups"),
    target: targetName,
    backups: list(backupId, 200),
  }),
  /** Answered with `listed-backups`. */
  "list-backups": object({ kind: oneOf("list-backups"), item }),
  /** Answered with `backup-entries`. The path is one inside of the backup, never one on the machine. */
  "browse-backup": object({
    kind: oneOf("browse-backup"),
    target: targetName,
    backup: backupId,
    path: inside,
  }),
  /** The machine chooses where it goes: next to where it was, under another name. */
  "restore-files": object({
    kind: oneOf("restore-files"),
    target: targetName,
    backup: backupId,
    path: inside,
  }),
  "restore-app": object({
    kind: oneOf("restore-app"),
    app: appName,
    target: targetName,
    backup: backupId,
    /** The version of the app to run with the data. */
    version: oneOf("now", "then"),
    /** What the machine has said in `asks`. */
    accepts: optional(words),
  }),
  "restore-machine": object({
    kind: oneOf("restore-machine"),
    target: targetName,
  }),
  /** The copies of the disk of a VM. Answered with `vm-copies`. */
  "list-vm-copies": object({ kind: oneOf("list-vm-copies"), vm: vmName }),
  /** Restores a copy of a VM disk to a new disk. The original disk and the copies stay. */
  "restore-vm-copy": object({
    kind: oneOf("restore-vm-copy"),
    vm: vmName,
    source: datasetName,
    to: datasetName,
    snapshot: vmCopySnapshot,
    guid: vmCopyGuid,
    disk: datasetName,
  }),
  /** Encrypts what the backups need, for the files in Git. Answered with `sealed-backup`. */
  "seal-backup": object({
    kind: oneOf("seal-backup"),
    /** Refused when Git has one, because the old backups need that. */
    password: optional(text(200, /^[\x21-\x7e]{16,}$/)),
    /** A part of a config of rclone with one service. */
    rclone: optional(exactly(32 * 1024)),
  }),
};
export type RequestKind = keyof typeof requests;
/** A request that changes one app. */
export type AppRequest = Extract<
  Request,
  {
    kind:
      | "deploy"
      | "app-action"
      | "undo-app"
      | "remove-app"
      | "run-job"
      | "restore-app";
  }
>;
export type Request = ReturnType<(typeof requests)[RequestKind]>;

export function parseRequest(value: unknown): Request {
  const kind = oneOf(...(Object.keys(requests) as RequestKind[]))(
    (value as { kind?: unknown } | null)?.kind,
  );
  return requests[kind](value);
}

// What the agent says.

/** An update can fail even when the machine restores the previous state successfully. */
const recoveryFields = {
  failedAt: optional(text(100)),
  status: oneOf("running", "succeeded"),
};
export const recoveryProgress = object(recoveryFields);
export const recordedRecovery = object({ title: text(100), ...recoveryFields });

/** One request that is being carried out. The agent keeps the last few on its disk. */
const job = object({
  /** The den's id of the request. */
  id,
  kind: oneOf(...(Object.keys(requests) as RequestKind[])),
  status: oneOf("running", "succeeded", "failed"),
  /** What it does now, for example "Downloading the new version". */
  step: optional(text(100)),
  recovery: optional(recoveryProgress),
  /** Why it failed and what to do, in a sentence for people. */
  problem: optional(text(1500)),
  /** The app that it changes. */
  app: optional(appName),
  /** The automation of the app that it runs. */
  job: optional(service),
  /** What an `app-action` does. */
  action: optional(oneOf("start", "stop", "restart")),
  /** What else there is to know about a success. */
  note: optional(words),
  /** It failed before anything changed, and works when somebody agrees to this. */
  asks: optional(words),
  /** Which den has asked for it. Missing for one from the machine itself. */
  den: optional(oneOf("main", "home")),
  startedAt: optional(date),
  endedAt: optional(date),
});
export type Job = ReturnType<typeof job>;

/** Leaves out what a newer version says and this one can't know. A home den can be one version behind. */
function knownOnes<T>(shape: Shape<T>, longest: number): Shape<T[]> {
  return (value) =>
    list((one) => {
      try {
        return [shape(one)];
      } catch (error) {
        if (error instanceof ShapeError) return [];
        throw error;
      }
    }, longest)(value).flat();
}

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
  /** What is wrong with it, set when it's failing, for example "12 damaged sectors." */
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
  fsType: optional(text(32)),
  /** Kernel name of the mounted device, which may be a partition or mapped volume. */
  device: optional(text(100, /^[\w!.-]+$/)),
  diskIds: optional(list(id, 200)),
  usage,
  readOnly: optional(flag),
});
export type FileSystemReport = ReturnType<typeof fileSystem>;

/** `Pool` in types.ts, without what only the den knows. */
const pool = object({
  name: text(100),
  mountPath: optional(text(300)),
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
  contents: list(
    object({
      ...{ label: text(200), bytes },
      /** The name of the app that the folder belongs to, if there is such an app. */
      app: optional(text(300)),
      /** The full name of a volume, such as "tank/vms/dev". */
      volume: optional(text(500)),
      /** The dataset that is all of this, such as "tank/photos". */
      folder: optional(text(500)),
      /** Unset for files, and for whatever nobody can name. */
      kind: optional(oneOf("apps", "vms", "snapshots", "system", "reserved")),
    }),
    200,
  ),
});
export type PoolReport = ReturnType<typeof pool>;

const updates = object({
  /** When the last look succeeded. */
  checkedAt: optional(date),
  /** Why the last look failed, in a sentence for people. */
  problem: optional(words),
  /** That is because the update isn't signed by whoever makes the system. */
  isRefused: optional(flag),
  /** The version that runs. */
  runs: optional(object({ name: text(100), builtAt: optional(date) })),
  /** The version of the system that waits. The `id` names exactly this one. */
  available: optional(
    object({
      ...{ id, from: optional(text(100)), to: text(100) },
      /** Since when there has been an update, maybe an earlier one. */
      since: optional(date),
      isDownloaded: optional(flag),
      /** It closes a serious security hole that the version that runs has. */
      isUrgent: optional(flag),
      /** When this machine first heard of that. */
      urgentSince: optional(date),
      /** The machine has tried it, and went back by itself. */
      failedBefore: optional(flag),
      /** Why it couldn't be downloaded. */
      problem: optional(words),
    }),
  ),
  /** Since when it stays with an older version. */
  pausedAt: optional(date),
  /** The version that somebody has chosen, and that the machine went back from by itself. */
  wentBackFrom: optional(text(100)),
  /** The versions that it can go to, newest first. */
  versions: optional(list(systemVersion, 100)),
  /**
   * What waits on a machine with its own Debian, by the list that Debian has fetched last. `checkedAt` is
   * the age of that list. Missing when nobody knows.
   */
  debian: optional(
    object({
      /** Names exactly these versions. */
      id,
      waiting: list(
        object({
          ...{ name: text(100), from: text(100), to: text(100) },
          isSecurity: optional(flag),
        }),
        300,
      ),
      /** How many there are, also when the list is cut off. */
      count: whole(),
      /** Packages that have a new version and stay as they are. */
      held: optional(list(text(100), 100)),
      /** The machine can install them when the den asks for it. */
      canInstall: optional(flag),
    }),
  ),
  /** What was installed on a machine with its own Debian, whoever did it. Oldest first. */
  history: optional(
    knownOnes(
      object({
        id,
        ...{ startedAt: date, endedAt: date },
        /** SnakeDen, the automatic updates of Debian, or somebody on the machine. */
        by: oneOf("snakeden", "debian", "person"),
        hasFailed: optional(oneOfTrue),
        /** Without `from`, it's new. Without `to`, it's gone. The end can be missing. */
        packages: list(
          object({
            name: text(100),
            ...{ from: optional(text(100)), to: optional(text(100)) },
          }),
          200,
        ),
        /** All of them. */
        count: whole(1),
      }),
      10,
    ),
  ),
});
export type UpdatesReport = ReturnType<typeof updates>;

/** A file in /etc that isn't as the system brought it. */
const changedFile = object({
  /** Stays the same for the same file. */
  id,
  /** For example "/etc/hosts". */
  path: text(300),
  kind: oneOf("added", "changed", "removed"),
  /** What is different, where only a part of it counts. */
  note: optional(text(300)),
  /** Whether it surely holds no secret, so that the den may ask for the difference. */
  canShow: optional(flag),
});
export type ChangedFile = ReturnType<typeof changedFile>;

export const parseReport = object({
  /** The clock of the machine. The den moves all other dates by the difference. */
  now: date,
  bootId,
  startedAt: date,
  agentVersion: whole(1),
  /** The agent also says how busy the machine is. */
  tellsUsage: optional(oneOfTrue),
  architecture: oneOf(...architectures),
  /** For example "AlmaLinux 10.3". */
  system: text(100),
  /**
   * Set when the system isn't SnakeDen's: the agent then runs as a service on Debian, or as a container on
   * something like TrueNAS. It only looks after the apps there.
   */
  host: optional(oneOf("debian", "container")),
  disks: list(disk, 200),
  fileSystems: list(fileSystem, 200),
  pools: list(pool, 50),
  updates: optional(updates),
  /** Set when the machine needs a restart, with the moment since when. */
  restartNeededSince: optional(date),
  /** The system before the last update, when the machine can go back to it. */
  previous: optional(object({ id, name: text(200) })),
  /** Errors since the start that the memory couldn't correct. Undefined when it can't notice them. */
  memoryErrors: optional(whole()),
  /** What somebody has changed by hand. Undefined when it couldn't be found out. */
  changedFiles: optional(
    object({ files: list(changedFile, 200), isCut: optional(flag) }),
  ),
  /** Newest last. */
  jobs: knownOnes(job, 20),
});
export type Report = ReturnType<typeof parseReport>;

const sentences = text(2000);
/** A path inside the folder of an app. The den changes files in Git by these, so none may lead out of it. */
const place: Shape<string> = (value) => {
  const path = text(4096)(value);
  const isInside = path
    .split("/")
    .every((part) => part !== "" && part !== "." && part !== "..");
  if (!isInside) throw new ShapeError("Expected a path inside the folder.");
  return path;
};
/** A browser opens these. */
const webAddress = text(2000, /^https?:\/\//i);
const action = oneOf(
  ...(["deploy", "start", "stop", "restart", "remove", "undo"] as const),
  ...(["restore", "job"] as const),
);
/** The den writes these into Git. */
const localImage = text(100, /^local(\/[a-z0-9-]+){1,2}$/);
const imageTag = text(128, /^\w[\w.-]*$/);
const source = object({ repo: webAddress, ref: text(200) });
/** Set for an automation that builds an image. A folder is one of the app itself. */
const builds: Shape<
  { image: string } & (ReturnType<typeof source> | { folder: string })
> = (value) => {
  const { image, folder } = object({
    ...{ image: localImage, folder: optional(place) },
  })(value);
  return { image, ...(folder ? { folder } : source(value)) };
};
const appResult = object({
  id,
  app: appName,
  action,
  startedAt: date,
  endedAt: date,
  succeeded: flag,
  message: optional(sentences),
  step: optional(text(300)),
  recovery: optional(recordedRecovery),
  commit: optional(commit),
  job: optional(service),
  stopped: optional(oneOfTrue),
  snapshot: optional(id),
});
const mistakeFields = {
  /** From the top of the repo. */
  file: text(1000),
  line: optional(whole()),
  text: sentences,
  /** Set when the file is a folder, or isn't there and should be. */
  kind: optional(oneOf("folder", "missing")),
  /** As in `Problem`. */
  cause: optional(oneOf("key", "other-file")),
};
const mistake = object(mistakeFields);
/** Something in the config repo that a person has to correct. */
export type Mistake = ReturnType<typeof mistake>;
const repoMistake = object({
  ...mistakeFields,
  /** The machine takes over nothing from its machine.toml until then. */
  stopsMachine: optional(oneOfTrue),
});
export type RepoMistake = ReturnType<typeof repoMistake>;

const appReport = object({
  id: appName,
  about: object({
    name: text(300),
    description: optional(sentences),
    icon: optional(webAddress),
    group: optional(text(300)),
    links: list(object({ label: text(300), url: webAddress })),
    updates: oneOf("ask", "auto"),
    jobs: list(
      object({
        name: text(300),
        service,
        schedule: optional(text(300)),
        /** It runs when this repo has a new version. */
        source: optional(source),
        builds: optional(builds),
        /** It never runs by itself, whatever its schedule says. */
        isOff: optional(oneOfTrue),
      }),
    ),
  }),
  state: oneOf(
    ...(["running", "starting", "stopped", "partial"] as const),
    ...(["unhealthy", "missing", "unknown"] as const),
  ),
  services: list(
    object({
      name: service,
      role: oneOf("service", "once", "job"),
      image: sentences,
      version: optional(text(300)),
      state: oneOf(
        ...(["running", "starting", "stopped"] as const),
        ...(["unhealthy", "failed", "done"] as const),
      ),
      startedAt: optional(date),
    }),
  ),
  deployed: optional(object({ commit, folder: id, at: date })),
  stopped: optional(oneOfTrue),
  busy: optional(object({ action, step: text(300), startedAt: date })),
  problem: optional(sentences),
  /** The files in its folder in Git, with Git's id of what each one holds. */
  files: optional(list(object({ path: place, id: commit }), 200)),
  changes: optional(
    object({
      id,
      commit,
      folder: id,
      files: list(
        object({
          path: place,
          kind: oneOf("added", "changed", "removed"),
          diff: optional(lines(100_000)),
        }),
        500,
      ),
      images: list(
        object({
          service,
          from: optional(sentences),
          to: optional(sentences),
        }),
      ),
      problems: list(sentences),
      /** The same with their places. An older agent doesn't say them. */
      mistakes: optional(list(mistake, 50)),
      failedBefore: optional(object({ at: date, message: sentences })),
    }),
  ),
  goneFromGit: optional(oneOfTrue),
  snapshots: list(
    object({
      id,
      at: date,
      before: oneOf("deploy", "undo", "restore"),
      commit,
      images: list(object({ service, image: sentences })),
    }),
  ),
  data: optional(object({ bytes, measuredAt: date })),
  history: list(appResult),
  /** The newest version of each project that is built there. */
  built: optional(
    list(
      object({
        ...{ image: localImage, tag: imageTag, commit, at: date },
        isOld: optional(flag),
      }),
      100,
    ),
  ),
  newer: optional(
    list(
      object({
        ...{ image: sentences, to: sentences },
        step: optional(oneOf("unsure", "major")),
        ...{ why: optional(sentences), highest: optional(sentences) },
        names: optional(object({ from: sentences, to: sentences })),
        source: optional(webAddress),
      }),
      100,
    ),
  ),
  /**
   * The automation that builds an image for the change of the app that goes on now. `about` may not have it,
   * because the change can be the one that brings it.
   */
  building: optional(object({ service, name: text(300) })),
  /** Images that run in the place of those that Git names. The den writes them there. */
  renewed: optional(
    list(object({ service, before: sentences, image: sentences })),
  ),
  newerProblem: optional(sentences),
  jobProblems: optional(list(object({ job: service, text: sentences }), 100)),
  jobsSince: optional(list(object({ job: service, at: date }), 100)),
});
/** What the engine says about one app, as it travels. */
export type ReportedApp = ReturnType<typeof appReport>;

const apps = object({
  /** The clock of the machine, as in a report. */
  now: date,
  /** The newest commit of the config repo that it has seen, with the first line of its message. */
  commit: optional(object({ id: commit, message: text(300) })),
  /** When it last got an answer from Git. */
  checkedAt: optional(date),
  /** Why it can't read Git or run apps. */
  problem: optional(words),
  /** The public half of the key that opens the secrets of this machine. */
  secretsKey: optional(text(100, /^age1[a-z0-9]+$/)),
  /** Whether `.sops.yaml` names it for this machine. "other" means that it names only others. */
  keyInGit: optional(oneOf("yes", "no", "other")),
  apps: list(appReport, 300),
  /**
   * What is wrong in the part of the config repo that is about this machine, besides what `changes` says.
   * Missing from an older agent, and before the first look.
   */
  mistakes: optional(list(repoMistake, 50)),
  /** When automations run next. */
  nextRuns: list(object({ app: appName, job: service, at: date }), 500),
  /**
   * Set when it knows automations that run a command in a part of an app or are turned off, and takes
   * over changes of automations while the app runs. The time zone is that of all schedules.
   */
  automations: optional(object({ timeZone: text(100) })),
});
export type AppsState = ReturnType<typeof apps>;
export const parseApps = apps;

const logLine = object({
  at: optional(date),
  service,
  stream: oneOf("stdout", "stderr"),
  text: lines(8 * 1024),
});
export type LogLine = ReturnType<typeof logLine>;
export const parseLogLine = logLine;

/** What the agent says about the machine itself, as `machine/types.ts` explains it. */
const ownState = object({
  /** The clock of the machine, as in a report. */
  now: date,
  /** Why it can't tell what differs from Git. */
  problem: optional(words),
  /** What differs between the machine and its machine.toml. Missing until it has looked. */
  look: optional(
    object({
      /** Names exactly these changes, so that nobody agrees to others. */
      id,
      /** What Git calls the content of the machine.toml that this is about. */
      file: optional(commit),
      /** The newest format of machine.toml that it can read. See `machineFormat`. */
      format: optional(whole()),
      at: date,
      changes: list(
        object({
          title: text(300),
          details: optional(list(text(500), 100)),
          warning: optional(words),
        }),
        200,
      ),
      /** What a person has to do on the machine or in Git. */
      problems: list(text(1000), 50),
      /** The machine can't make these changes. A person has to. */
      isOnlyShown: optional(oneOfTrue),
    }),
  ),
  /** Changes that the machine undoes unless somebody keeps them. */
  trial: optional(object({ titles: list(text(300), 200), until: date })),
  /** What the last change of the machine couldn't do. */
  failed: optional(
    object({
      at: date,
      changes: list(object({ title: text(300), problem: text(1500) }), 50),
    }),
  ),
  missingPools: list(text(100), 50),
  shares: list(
    object({
      name: text(200),
      path: text(1000),
      users: list(text(100)),
      /** Those of them who can change files. An older agent only says whether all can. */
      writers: optional(list(text(100))),
      isWritable: flag,
      problem: optional(words),
    }),
    200,
  ),
  exports: list(
    object({
      path: text(1000),
      client: text(100),
      /** Missing from an older agent, whose exports have only one. */
      clients: optional(list(text(100))),
      user: text(100),
      isReadOnly: optional(oneOfTrue),
      problem: optional(words),
    }),
    200,
  ),
  snapshots: list(
    object({
      dataset: text(300),
      schedule: text(100),
      keep: whole(),
      lastAt: optional(date),
      nextAt: optional(date),
      problem: optional(words),
    }),
    200,
  ),
  ups: optional(
    object({
      name: optional(text(200)),
      power: oneOf("outlet", "battery", "unknown"),
      since: optional(date),
      isLow: flag,
      needsNewBattery: flag,
      charge: optional(number(0, 100)),
      runtimeSeconds: optional(number(0, 10_000_000)),
      load: optional(number(0, 1000)),
      problem: optional(words),
    }),
  ),
  /** The app here that answers for the names at home, such as Pi-hole. */
  dns: optional(
    object({
      app: appName,
      name: text(300),
      answers: flag,
      /** How many names of apps it gets from here, and which of them it doesn't know. */
      names: whole(),
      missing: list(text(253), 50),
      /** Machines whose addresses only open over Tailscale, so that they have no names here. */
      closed: optional(list(text(100), 50)),
      problem: optional(words),
      /** This machine asks it too, so it could never repair it. */
      asksItself: optional(oneOfTrue),
      /** Missing when it doesn't say. */
      blocks: optional(flag),
      pausedUntil: optional(date),
    }),
  ),
  /** The tokens of GitHub in the secrets of this machine that end some day. */
  tokens: optional(list(object({ name: text(200), endsAt: date }), 20)),
  /** What came back after the last outage. It's there for a day. */
  comeback: optional(
    object({
      at: date,
      /** "battery": the UPS was almost empty. "cut": the machine went off without shutting down. */
      cause: oneOf("battery", "cut"),
      apps: whole(),
      vms: whole(),
      missingApps: list(text(300), 20),
      missingVms: list(text(300), 20),
    }),
  ),
  /** Disks that should have tested themselves long ago, and why they didn't. */
  untestedDisks: optional(
    list(object({ id, name: text(100), problem: optional(words) }), 200),
  ),
  vms: list(
    object({
      name: vmName,
      cpus: whole(0, 10_000),
      memory: whole(),
      autostart: flag,
      state: oneOf("running", "stopped", "missing", "failed", "unknown"),
      address: optional(ipAddress),
      network: optional(
        object({
          cards: list(
            object({
              name: text(40),
              mac: macAddress,
              network: optional(text(40)),
              isHome: optional(oneOfTrue),
              isUp: optional(flag),
              addresses: list(ipAddress, 20),
            }),
            20,
          ),
          others: list(
            object({ name: text(40), addresses: list(ipAddress, 20) }),
            20,
          ),
          hasTools: optional(flag),
          lastAddress: optional(ipAddress),
        }),
      ),
      states: optional(
        list(
          object({
            id: savedState,
            at: date,
            isBeforeUndo: optional(oneOfTrue),
          }),
          100,
        ),
      ),
      /** The path of a file, or the name of a volume. */
      disk: optional(text(500)),
      /** What the file of its disk takes. */
      fileBytes: optional(bytes),
      problem: optional(words),
    }),
    100,
  ),
  news: list(
    object({
      at: date,
      about: oneOf("pool", "disk"),
      name: text(100),
      text: words,
      isUrgent: flag,
      isGood: optional(oneOfTrue),
    }),
    100,
  ),
});
export type OwnState = ReturnType<typeof ownState>;
export const parseOwnState = ownState;

export type { BackupsState } from "./backup-shapes.ts";
export const parseBackups = backupsState;

const needs = {
  /** How many threads it keeps busy, for example 0.5. Missing at the first look. */
  cores: optional(number(0, 10_000)),
  /** Without the files that Linux only keeps in memory for the next time. */
  memoryBytes: bytes,
};
/** How busy the machine is now. The system needs what no app and no VM does. */
const usageReport = {
  /** Agents from before December 2026 only know what the apps need. */
  machine: optional(
    object({
      /** How many threads the processor has. */
      threads: whole(1, 10_000),
      cores: needs.cores,
      memory: usage,
    }),
  ),
  /** Those that run. */
  apps: list(object({ app: appName, ...needs }), 300),
  vms: optional(
    list(
      object({
        ...{ vm: vmName, ...needs },
        /** What its network cards have moved since the VM has started, seen from the VM. */
        cards: optional(
          list(
            object({
              ...{ mac: macAddress, received: bytes, sent: bytes },
              /** Now, in bytes. Missing at the first look. */
              ...{
                receivedPerSecond: optional(bytes),
                sentPerSecond: optional(bytes),
              },
            }),
            20,
          ),
        ),
      }),
      100,
    ),
  ),
};
export type UsageReport = Omit<
  Extract<AgentMessage, { type: "usage" }>,
  "type"
>;

const agentMessages = {
  /** The machine itself, when something has changed. */
  machine: object({ type: oneOf("machine"), machine: ownState }),
  /** All apps of the machine, when something has changed. */
  apps: object({ type: oneOf("apps"), apps }),
  /** Lines for the request `id`. */
  log: object({ type: oneOf("log"), id, lines: list(logLine, 5000) }),
  /** The request `id` gets no more lines. */
  "log-end": object({
    type: oneOf("log-end"),
    id,
    problem: optional(words),
  }),
  /** The last lines, without any secret. */
  "job-log": object({ type: oneOf("job-log"), id, lines: list(logLine, 5000) }),
  /** The whole `secrets.env` of the app with the new values. The den knows where that is. */
  sealed: object({
    ...{ type: oneOf("sealed"), id, text: exactly(200_000) },
    /** What Git calls the file that they were put into. Missing when there was none. */
    seen: optional(commit),
  }),
  /** What the console of a VM shows, for the request `id`. */
  console: object({ type: oneOf("console"), id, data: consoleBytes }),
  "console-end": object({
    ...{ type: oneOf("console-end"), id, problem: optional(words) },
  }),
  places: object({
    type: oneOf("places"),
    id,
    places: object({
      pools: list(object({ name: text(100), freeBytes: bytes }), 50),
      folders: list(text(300), 1000),
      isos: list(object({ path: text(300), bytes }), 100),
      disks: list(text(300), 500),
      /** The numbers of the users and groups that own something there. */
      owners: list(whole(), 1000),
      isCut: optional(oneOfTrue),
    }),
  }),
  usage: object({ type: oneOf("usage"), ...usageReport }),
  /** How busy the machine was in the last hour. It comes with each new line, and each time a minute ends. */
  "past-usage": object({
    type: oneOf("past-usage"),
    /** The clock of the machine. */
    now: date,
    /** The last minute in the lists, by its start. */
    endedAt: date,
    /** Shares from 0 to 1, one for each minute, oldest first. Null when nobody has measured. */
    processor: list(nullable(number(0, 1)), 60),
    memory: list(nullable(number(0, 1)), 60),
    /** The highest moment of each minute. */
    peaks: object({
      processor: list(nullable(number(0, 1)), 60),
      memory: list(nullable(number(0, 1)), 60),
    }),
  }),
  /** The backups, when something about them has changed. */
  backups: object({ type: oneOf("backups"), backups: backupsState }),
  "listed-backups": object({
    ...{ type: oneOf("listed-backups"), id, listed: listedBackups },
  }),
  "vm-copies": object({
    ...{ type: oneOf("vm-copies"), id, listed: listedVmCopies },
  }),
  "backup-entries": object({
    ...{ type: oneOf("backup-entries"), id, listed: backupEntries },
  }),
  "sealed-backup": object({
    type: oneOf("sealed-backup"),
    id,
    /** The new text of backup.env and of backup/rclone.conf, as far as they change. */
    secrets: optional(exactly(200_000)),
    rclone: optional(exactly(200_000)),
    /** What the service is called in it, which can be another name than the one that was sent. */
    remote: optional(text(100, /^[\w.+@-][\w.+@ -]*$/)),
  }),
  /** The difference as git writes it, without its head. */
  "file-change": object({
    ...{ type: oneOf("file-change"), id, diff: lines(200_000) },
  }),
  report: object({ type: oneOf("report"), report: parseReport }),
  job: object({ type: oneOf("job"), job }),
  /** Every 20 seconds, so that a request can be told from one that was held back on the way. */
  alive: object({ type: oneOf("alive") }),
};
export type AgentMessage = ReturnType<
  (typeof agentMessages)[keyof typeof agentMessages]
>;
/** Whether a newer version of the agent says something that this den doesn't know yet. */
export function isNewKind(value: unknown): boolean {
  const type = typeOf(value);
  return (
    typeof type === "string" &&
    /^[a-z-]{1,40}$/.test(type) &&
    !Object.hasOwn(agentMessages, type) &&
    // What only the den says never comes from an agent.
    !Object.hasOwn(denMessages, type)
  );
}
export function parseAgentMessage(value: unknown): AgentMessage {
  const type = oneOf(
    ...(Object.keys(agentMessages) as (keyof typeof agentMessages)[]),
  )(typeOf(value));
  return agentMessages[type](value);
}

const denMessages = {
  request: object({
    type: oneOf("request"),
    id,
    /**
     * The number of the last sealed message that the den had received. The agent refuses the request when
     * it sent the one after that more than `longestDelayMs` ago.
     */
    after: whole(),
    request: parseRequest as Shape<Request>,
  }),
  /** Ends what `follow-logs` with this id has begun. */
  "stop-logs": object({ type: oneOf("stop-logs"), id }),
  /** What somebody types into the console that `open-console` with this id has opened. */
  "console-input": object({
    ...{ type: oneOf("console-input"), id, data: consoleBytes },
  }),
  "console-size": object({ type: oneOf("console-size"), id, ...consoleSize }),
  "close-console": object({ type: oneOf("close-console"), id }),
  /**
   * What the machine needs to read the config repo. The den sends it at
   * the start of each connection, and again when something changes.
   */
  "config-access": object({
    type: oneOf("config-access"),
    repo: optional(
      object({
        /** Without a secret in it. The machine keeps the first one and refuses another. */
        url: text(300, repoAddress),
        /** It can only read. */
        token: optional(exactly(1000)),
      }),
    ),
  }),
  /**
   * The den at home, which the machine then trusts too. The main den says this at the start of each
   * connection and when it changes. Without one, a den at home from before is forgotten.
   */
  "home-den": object({
    type: oneOf("home-den"),
    den: optional(object({ url: denUrl, denKey: bytes32 })),
  }),
  /** The den has read everything until here, so the line works. */
  heard: object({ type: oneOf("heard") }),
};
export type ConfigAccess = Omit<
  ReturnType<(typeof denMessages)["config-access"]>,
  "type"
>;
export type HomeDen = NonNullable<
  ReturnType<(typeof denMessages)["home-den"]>["den"]
>;
export type DenMessage = ReturnType<
  (typeof denMessages)[keyof typeof denMessages]
>;
export function parseDenMessage(value: unknown): DenMessage {
  const type = oneOf(
    ...(Object.keys(denMessages) as (keyof typeof denMessages)[]),
  )(typeOf(value));
  return denMessages[type](value);
}

function typeOf(value: unknown): unknown {
  return (value as { type?: unknown } | null)?.type;
}
