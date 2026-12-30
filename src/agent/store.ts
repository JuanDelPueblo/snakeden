import {
  chmodSync,
  chownSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  type Job,
  parseRequest,
  recoveryProgress,
  type Request,
} from "./protocol.ts";
import { hashOf, isKeyPair, type KeyPair, newKeyPair } from "./seal.ts";
import {
  date,
  flag,
  list,
  object,
  oneOf,
  optional,
  type Shape,
  text,
  whole,
} from "./shape.ts";
import { AgentProblem } from "./system.ts";

export const usualFolder = "/var/lib/snakeden";
/** A container on TrueNAS has it on a pool, because an update of TrueNAS replaces /var/lib. */
export const dataFolder = process.env.SNAKEDEN_FOLDER || usualFolder;
const keptJobs = 20;

const keyPair: Shape<KeyPair> = (value) => {
  const keys = object({ publicKey: text(43), privateKey: text(43) })(value);
  if (!isKeyPair(keys)) throw new Error("The keys don't belong together.");
  return keys;
};

const parseState = object({
  /** The one that the den told last, and until that one has worked, the one that worked before. */
  addresses: list(text(300), 2),
  /** What somebody last gave on the machine itself. It stays, so a wrong one from the den can't cut it off. */
  given: text(300),
  machineId: text(100),
  denKey: text(43),
  keys: keyPair,
  /** The den at home, when the main den has named one. */
  home: optional(object({ url: text(300), denKey: text(43) })),
});
export type State = ReturnType<typeof parseState>;

/** In the order in which to try them. */
export const addressesOf = ({ addresses, given }: State) => [
  ...new Set([...addresses, given]),
];

/** What makes this machine the one that the den knows. */
export class Store {
  private readonly folder: string;
  private readonly statePath: string;
  private readonly copyPath: string;
  private readonly pendingPath: string;

  constructor(folder = dataFolder) {
    this.folder = folder;
    this.statePath = join(folder, "state.json");
    this.copyPath = join(folder, "state.copy.json");
    this.pendingPath = join(folder, "pending.json");
  }

  /** Undefined when the machine hasn't joined. */
  read(): State | undefined {
    const state =
      readJson(this.statePath, parseState) ??
      readJson(this.copyPath, parseState);
    if (!state && (existsSync(this.statePath) || existsSync(this.copyPath))) {
      throw new AgentProblem(
        `The keys in ${this.statePath} are damaged. Add this machine again in SnakeDen, and run the new command here.`,
      );
    }
    return state;
  }

  save(state: State): void {
    const json = JSON.stringify(state);
    writeSafely(this.statePath, json);
    writeSafely(this.copyPath, json);
  }

  /** Changes nothing when the machine has joined anew in the meantime. */
  saveAddresses(of: State, addresses: string[]): void {
    const state = this.read();
    if (
      state?.keys.publicKey === of.keys.publicKey &&
      state.addresses.join() !== addresses.join()
    ) {
      this.save({ ...state, addresses });
    }
  }

  /** Trusts another den too, or none anymore. Answers whether that is new. */
  saveHome(home: State["home"]): boolean {
    const state = this.read();
    if (!state || JSON.stringify(state.home) === JSON.stringify(home)) {
      return false;
    }
    const { home: _, ...rest } = state;
    this.save({ ...rest, ...(home && { home }) });
    return true;
  }

  /**
   * The keys to join with. They are on the disk before the one-time key is used, so the same command works
   * again when the den's answer got lost.
   */
  keysFor(oneTimeKey: string): KeyPair {
    // Whoever made the folder may have left it open to others, and root runs the program in it.
    mkdirSync(this.folder, { recursive: true });
    chmodSync(this.folder, 0o700);
    const keyHash = hashOf(oneTimeKey);
    const pending = readJson(
      this.pendingPath,
      object({ keyHash: text(64), keys: keyPair }),
    );
    if (pending?.keyHash === keyHash) return pending.keys;
    const keys = newKeyPair();
    writeSafely(this.pendingPath, JSON.stringify({ keyHash, keys }));
    return keys;
  }

  /**
   * Deletes the keys and the jobs, and the folder when nobody else has something in it. The key for the
   * secrets in Git stays, because a machine without it can't open them when it joins again.
   */
  forget(): void {
    const looks = join(this.folder, "updates.json");
    const { statePath, copyPath, pendingPath } = this;
    for (const path of [statePath, copyPath, pendingPath, looks]) {
      rmSync(path, { force: true });
    }
    rmSync(join(this.folder, "jobs"), { recursive: true, force: true });
    try {
      rmdirSync(this.folder);
    } catch {
      // Something else is in it, or it's already gone.
    }
  }
}

const parseStoredJob = object({
  /** Grows with every job, because the clock can jump. */
  number: whole(1),
  /** Whether a process has started to carry it out. It must never happen twice. */
  begun: flag,
  request: parseRequest as Shape<Request>,
  status: oneOf("running", "succeeded", "failed"),
  step: optional(text(100)),
  recovery: optional(recoveryProgress),
  problem: optional(text(1500)),
  note: optional(text(500)),
  asks: optional(text(500)),
  /** Missing in one from an older version. */
  startedAt: optional(date),
  endedAt: optional(date),
  den: optional(oneOf("main", "home")),
});
type StoredJob = ReturnType<typeof parseStoredJob>;
type JobChange = Partial<
  Pick<StoredJob, "begun" | "status" | "problem" | "note" | "asks">
> & {
  step?: string;
  recovery?: Job["recovery"];
};

/**
 * One file for each job, because the service and the process of the job both write. At any time, only one of
 * them writes to the same file.
 */
export class JobStore {
  private readonly folder: string;

  constructor(folder = dataFolder) {
    this.folder = join(folder, "jobs");
  }

  /** False when this request was here before. */
  add(id: string, request: Request, begun: boolean, den?: Job["den"]): boolean {
    if (existsSync(this.path(id))) return false;
    const all = this.all();
    const number = Math.max(0, ...all.map(({ job }) => job.number)) + 1;
    const startedAt = new Date().toISOString();
    this.write(id, {
      ...{ number, begun, request, status: "running", startedAt },
      ...(den && { den }),
    });
    const done = all.filter(({ job }) => job.status !== "running");
    const tooMany = all.length + 1 - keptJobs;
    for (const old of done.slice(0, Math.max(0, tooMany))) {
      rmSync(this.path(old.id), { force: true });
    }
    return true;
  }

  /** Adds one that is over already. */
  record(
    id: string,
    request: Request,
    {
      startedAt,
      endedAt,
      note,
    }: { [K in "startedAt" | "endedAt" | "note"]: string },
  ): void {
    const number = Math.max(0, ...this.all().map(({ job }) => job.number)) + 1;
    this.write(id, {
      ...{ number, begun: true, request, status: "succeeded" },
      ...{ startedAt, endedAt, note: shorten(note, 500) },
    });
  }

  request(id: string): Request | undefined {
    return this.stored(id)?.request;
  }

  startedAt(id: string): string | undefined {
    return this.stored(id)?.startedAt;
  }

  /** The job with this id. One whose file is damaged has failed. */
  read(id: string): Job | undefined {
    const stored = this.stored(id);
    if (stored) return toJob(id, stored);
    if (!existsSync(this.path(id))) return undefined;
    return {
      id,
      kind: "report",
      status: "failed",
      problem: "The machine lost the record of this job. Check the machine.",
    };
  }

  /** Newest last. */
  list(): Job[] {
    return this.all()
      .map(({ id, job }) => toJob(id, job))
      .slice(-keptJobs);
  }

  change(id: string, change: JobChange): Job {
    const stored = this.stored(id);
    if (!stored) throw new Error(`There is no job ${id}.`);
    const { step, recovery, problem, note, ...rest } = { ...stored, ...change };
    const next: StoredJob = {
      ...rest,
      // What a tool said can be longer than the den accepts.
      ...(step && { step: shorten(step, 100) }),
      ...(step &&
        recovery && {
          recovery: {
            status: recovery.status,
            ...(recovery.failedAt && {
              failedAt: shorten(recovery.failedAt, 100),
            }),
          },
        }),
      ...(problem && { problem: shorten(problem, 1500) }),
      ...(note && { note: shorten(note, 500) }),
      ...(rest.status !== "running" && {
        endedAt: rest.endedAt ?? new Date().toISOString(),
      }),
    };
    this.write(id, next);
    return toJob(id, next);
  }

  /** Marks the job as begun. Undefined when it's already begun, or over. */
  begin(id: string): Request | undefined {
    const stored = this.stored(id);
    if (!stored || stored.begun || stored.status !== "running")
      return undefined;
    this.change(id, { begun: true });
    return stored.request;
  }

  private path(id: string): string {
    if (!/^[\w-]{1,64}$/.test(id)) throw new Error("That isn't a job.");
    return join(this.folder, `${id}.json`);
  }

  private stored(id: string): StoredJob | undefined {
    return readJson(this.path(id), parseStoredJob);
  }

  private write(id: string, job: StoredJob): void {
    writeSafely(this.path(id), JSON.stringify(job));
  }

  private all(): { id: string; job: StoredJob }[] {
    if (!existsSync(this.folder)) return [];
    return readdirSync(this.folder)
      .filter((name) => /^[\w-]{1,64}\.json$/.test(name))
      .map((name) => name.slice(0, -".json".length))
      .flatMap((id) => {
        const job = this.stored(id);
        return job ? [{ id, job }] : [];
      })
      .sort((a, b) => a.job.number - b.job.number);
  }
}

function toJob(
  id: string,
  { request, status, step, problem, note, asks, ...about }: StoredJob,
): Job {
  return {
    id,
    kind: request.kind,
    status,
    ...(step && { step }),
    ...(step && about.recovery && { recovery: about.recovery }),
    ...(problem && { problem }),
    ...(note && { note }),
    ...(asks && { asks }),
    ...("app" in request && { app: request.app }),
    ...(request.kind === "run-job" && { job: request.job }),
    ...(request.kind === "app-action" && { action: request.action }),
    ...(about.den && { den: about.den }),
    ...(about.startedAt && { startedAt: about.startedAt }),
    ...(about.endedAt && { endedAt: about.endedAt }),
  };
}

export const shorten = (value: string, longest: number) =>
  value.length <= longest
    ? value.toWellFormed()
    : `${value.slice(0, longest - 1).toWellFormed()}…`;

/** Undefined when it isn't there or doesn't fit. */
export function readJson<T>(path: string, shape: Shape<T>): T | undefined {
  try {
    return shape(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    return undefined;
  }
}

/** Afterwards the whole text is on the disk, or the file is as before, even if the power fails. */
export function writeSafely(
  path: string,
  content: string | Uint8Array,
  mode = 0o600,
  /** The number of the group that it belongs to. */
  group?: number,
): void {
  const folder = dirname(path);
  if (!existsSync(folder)) mkdirSync(folder, { recursive: true, mode: 0o700 });
  const draft = `${path}.${process.pid}.tmp`;
  try {
    const file = openSync(draft, "w", mode);
    try {
      // On a disk that is almost full, one call can write less than all of it, without an error.
      const bytes =
        typeof content === "string" ? Buffer.from(content) : content;
      for (let done = 0; done < bytes.length;) {
        const written = writeSync(file, bytes, done);
        if (written === 0) throw new Error(`Can't write all of ${path}.`);
        done += written;
      }
      fsyncSync(file);
    } finally {
      closeSync(file);
    }
    if (group !== undefined) chownSync(draft, process.getuid!(), group);
    chmodSync(draft, mode);
    renameSync(draft, path);
  } catch (error) {
    rmSync(draft, { force: true });
    throw error;
  }
  syncFolder(folder);
}

/** A rename is on the disk only when its folder is. */
export function syncFolder(folder: string): void {
  const handle = openSync(folder, "r");
  try {
    fsyncSync(handle);
  } finally {
    closeSync(handle);
  }
}
