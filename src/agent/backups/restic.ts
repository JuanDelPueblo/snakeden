import { totalmem } from "node:os";
import type { Run } from "../run.ts";
import { shorten } from "../store.ts";
import { itemOf } from "./layout.ts";
import { BackupProblem, type Item } from "./types.ts";

/** How to get to the repository of one target. */
export type Access = {
  /** The name of the target, for people. */
  name: string;
  /** As restic writes it, without any secret. */
  repository: string;
  environment: Record<string, string>;
  /** Over a network, so asking is slow and files should be large. */
  isRemote: boolean;
  /** In KiB per second. */
  uploadLimit?: number;
  /** Takes out of a text what nobody may see. */
  hide: (text: string) => string;
};

export type TargetProblemKind =
  | "missing"
  | "half-made"
  | "locked"
  | "password"
  | "full"
  | "unreachable"
  | "sign-in"
  | "stopped"
  | "other";

/** Something is wrong with a target, not with what goes there. */
export class TargetProblem extends BackupProblem {
  override name = "TargetProblem";
  readonly kind: TargetProblemKind;

  constructor(kind: TargetProblemKind, message: string) {
    super(message);
    this.kind = kind;
  }
}

type Message = Record<string, unknown> & { message_type?: string };
type Answer = {
  code: number;
  out: string;
  error: string;
  /** Each line that is JSON, except the ones that only tell how far it is. */
  messages: Message[];
};
type CallOptions = {
  /** Where paths begin. */
  folder?: string;
  timeoutMs?: number;
  /** How far it is, from 0 to 1. */
  onProgress?: (part: number) => void;
  /** Codes that aren't errors. */
  allowed?: number[];
};

export type Backup = {
  id: string;
  at: string;
  item: Item;
  isIncomplete: boolean;
  bytes?: number;
  files?: number;
};

export type Saved = {
  id: string;
  bytes: number;
  addedBytes: number;
  files: number;
  /** Files that restic had to read, because they are new or changed. */
  readFiles: number;
  /** What couldn't be read. */
  problems: string[];
};

const minutes = 60_000;
const hours = 60 * minutes;
/** Without any progress for this long, nothing will come any more. */
const stallMs = 3 * hours;
const longestRunMs = 20 * 24 * hours;
/** On a backup that has files missing. It's another group for `forget`, so it never replaces a whole one. */
const incompleteTag = "incomplete";

export class Restic {
  private readonly run: Run;
  private readonly access: Access;
  private readonly machine: string;
  private readonly signal: AbortSignal | undefined;
  private readonly hostname: string;

  constructor(options: {
    run: Run;
    access: Access;
    /** The name of the machine, which the backups carry. */
    machine: string;
    /** The one that restic itself writes into its locks. */
    hostname: string;
    signal?: AbortSignal;
  }) {
    this.run = options.run;
    this.access = options.access;
    this.machine = options.machine;
    this.hostname = options.hostname;
    this.signal = options.signal;
  }

  /** The id of the repository. A problem of the kind "missing" when nothing is there. */
  async id(timeoutMs = 20 * minutes): Promise<string> {
    const command = ["cat", "config", "--no-lock"];
    const { out } = await this.call(command, { timeoutMs });
    const { id } = JSON.parse(out) as { id?: unknown };
    if (typeof id !== "string") throw new Error("The repository has no id.");
    return id;
  }

  async init(): Promise<string> {
    const { messages } = await this.call(["init"], { timeoutMs: 20 * minutes });
    const id = messages.find((one) => one.message_type === "initialized")?.id;
    return typeof id === "string" ? id : await this.id();
  }

  /** Newest first. */
  async backups(): Promise<Backup[]> {
    const { out } = await this.call(["snapshots", "--no-lock"], {
      timeoutMs: hours,
    });
    return parseBackups(out);
  }

  /** Saves two names in a folder: the data and what is known about it. */
  async backUp(
    folder: string,
    names: string[],
    tag: string,
    parent: string | undefined,
    onProgress: (part: number) => void,
  ): Promise<Saved> {
    const { messages, code } = await this.call(
      [
        ...["backup", "--host", this.machine, "--tag", tag],
        // Without it, restic looks for one by the clock, which can be wrong.
        ...(parent ? ["--parent", parent] : []),
        ...this.packing(),
        ...names,
      ],
      // 3 means that some files couldn't be read.
      { folder, onProgress, allowed: [0, 3] },
    );
    const summary = messages.find((one) => one.message_type === "summary");
    const count = (name: string) => Number(summary?.[name] ?? 0);
    const id = summary?.snapshot_id;
    if (typeof id !== "string") {
      throw new Error("restic didn't say which backup it has made.");
    }
    const problems = errorsIn(messages).map(this.access.hide);
    if (code !== 0 && problems.length === 0) {
      problems.push("Nobody knows which files.");
    }
    return {
      id,
      bytes: count("total_bytes_processed"),
      addedBytes: count("data_added_packed"),
      files: count("total_files_processed"),
      readFiles: count("files_new") + count("files_changed"),
      problems,
    };
  }

  /** Answers with the id that it has from now on. */
  async markIncomplete(id: string): Promise<string> {
    const { messages } = await this.call(
      ["tag", "--add", incompleteTag, requireId(id)],
      { timeoutMs: hours },
    );
    const change = messages.find((one) => "new_snapshot_id" in one);
    return typeof change?.new_snapshot_id === "string"
      ? change.new_snapshot_id
      : id;
  }

  /**
   * Compares the target with what should be there. With a part, such as the 2nd of 9, it also reads that
   * part of the data. It answers with what is wrong.
   */
  async check(
    part?: { number: number; of: number },
    onProgress?: (part: number) => void,
  ): Promise<string | undefined> {
    const { messages, code } = await this.call(
      [
        "check",
        // It would otherwise get everything about the files anew each time.
        ...(part
          ? [`--read-data-subset=${part.number}/${part.of}`]
          : ["--with-cache"]),
      ],
      { allowed: [0, 1], ...(onProgress && { onProgress }) },
    );
    const summary = messages.find((one) => one.message_type === "summary");
    if (code === 0 && summary?.num_errors === 0) return undefined;
    const errors = errorsIn(messages).filter(
      (text) => !/troubleshooting|please open an issue|^restic /i.test(text),
    );
    return this.access.hide(shorten(errors.join(" ") || "Unknown", 1000));
  }

  /** Drops the backups that are too many. Their data stays until `prune`. */
  async forget(
    tags: string[],
    keep: { daily: number; weekly: number; monthly: number },
  ): Promise<void> {
    if (tags.length === 0) return;
    const amounts = Object.entries(keep).filter(([, amount]) => amount > 0);
    if (amounts.length === 0) throw new Error("Nothing would stay.");
    await this.call(
      [
        ...["forget", "--host", this.machine, "--group-by", "host,tags"],
        ...tags.flatMap((tag) => ["--tag", tag]),
        ...amounts.flatMap(([name, amount]) => [`--keep-${name}`, `${amount}`]),
      ],
      { timeoutMs: 6 * hours },
    );
  }

  /** Deletes data that no backup needs. It can be interrupted at any moment. */
  async prune(options: { isFull?: boolean } = {}): Promise<void> {
    await this.call([
      "prune",
      ...["--max-unused", "10%"],
      // To put half empty files together takes space first.
      ...(options.isFull ? ["--max-repack-size", "0"] : []),
      ...this.packing(),
    ]);
  }

  /** How much space everything takes there. */
  async size(): Promise<number | undefined> {
    const { messages } = await this.call(
      ["stats", "--mode", "raw-data", "--no-lock"],
      { timeoutMs: 6 * hours },
    );
    const size = messages.find((one) => "total_size" in one)?.total_size;
    return typeof size === "number" ? size : undefined;
  }

  /** The text of a small file in a backup. */
  async text(backup: string, path: string): Promise<string> {
    const { out } = await this.call(
      ["dump", "--no-lock", requireId(backup), path],
      { timeoutMs: hours },
    );
    return out;
  }

  /** What is in one folder of a backup, or undefined when the folder isn't there. */
  async entries(backup: string, folder: string): Promise<Message[]> {
    const { messages } = await this.call(
      ["ls", "--no-lock", requireId(backup), folder],
      { timeoutMs: hours },
    );
    return messages.filter((one) => one.message_type === "node");
  }

  /** How many bytes a restore would write. */
  async sizeOf(backup: string, paths: string[]): Promise<number> {
    const { messages } = await this.call(
      [
        ...["restore", "--dry-run", requireId(backup)],
        ...["--target", "/nonexistent", ...included(paths)],
      ],
      { timeoutMs: 6 * hours },
    );
    const summary = messages.find((one) => one.message_type === "summary");
    return Number(summary?.total_bytes ?? 0);
  }

  /** Writes some paths of a backup into a folder and reads them again to be sure. */
  async restore(
    backup: string,
    /** A folder in the backup that becomes the top. */
    top: string,
    paths: string[],
    to: string,
    onProgress?: (part: number) => void,
  ): Promise<{ files: number }> {
    const { messages } = await this.call(
      [
        ...["restore", `${requireId(backup)}:${top}`, "--target", to],
        ...["--verify", ...included(paths)],
      ],
      onProgress && { onProgress },
    );
    const problems = errorsIn(messages);
    if (problems.length > 0) throw this.problem(1, problems.join(" "));
    const summary = messages.find((one) => one.message_type === "summary");
    return { files: Number(summary?.files_restored ?? 0) };
  }

  /** Takes out what can't be read any more, so that the next backup brings it again. */
  async repair(): Promise<void> {
    await this.call(["repair", "index"]);
    // What is damaged inside is only found by reading it.
    const { messages } = await this.call(["check", "--read-data"], {
      allowed: [0, 1],
    });
    const summary = messages.find((one) => one.message_type === "summary");
    const broken = summary?.broken_packs;
    if (Array.isArray(broken) && broken.length > 0) {
      const ids = broken.filter((one) => /^[\da-f]{64}$/.test(String(one)));
      // It puts a copy of them where it runs, which nobody would ever look at.
      await this.call(["repair", "packs", ...ids.map(String)], {
        folder: this.access.environment.TMPDIR ?? "/tmp",
      });
    }
    await this.call(["repair", "snapshots", "--forget"]);
  }

  /** Large files are faster to delete and to list over a network. */
  private packing(): string[] {
    return this.access.isRemote ? ["--pack-size", "64"] : [];
  }

  private async call(
    command: string[],
    options: CallOptions = {},
  ): Promise<Answer> {
    const answer = await this.once(command, options);
    if (answer.code !== 11) return this.judge(answer, options);
    await this.clearLocks();
    return this.judge(await this.once(command, options), options);
  }

  private judge(answer: Answer, { allowed = [0] }: CallOptions): Answer {
    const { code, messages, error } = answer;
    const summary = messages.some((one) => one.message_type === "summary");
    // An allowed code without an answer is an ordinary error, such as a lost connection.
    if (allowed.includes(code) && (code === 0 || summary)) return answer;
    const fatal = messages.find((one) => one.message_type === "exit_error");
    const text = [
      typeof fatal?.message === "string" ? fatal.message : "",
      ...errorsIn(messages),
      ...error.split("\n").filter((line) => !line.startsWith("{")),
    ];
    throw this.problem(code, text.filter(Boolean).join("\n"));
  }

  private async once(
    command: string[],
    { folder, timeoutMs = longestRunMs, onProgress }: CallOptions,
  ): Promise<Answer> {
    const messages: Message[] = [];
    const stalled = new AbortController();
    let last = "";
    let lastMove = Date.now();
    const watching = setInterval(() => {
      if (Date.now() - lastMove > stallMs) stalled.abort();
    }, minutes);
    const onLine = (line: string) => {
      if (!line.startsWith("{")) return;
      let message: Message;
      try {
        message = JSON.parse(line);
      } catch {
        return;
      }
      if (message.message_type !== "status") {
        lastMove = Date.now();
        messages.push(message);
        return;
      }
      const { bytes_done, files_done, bytes_restored, files_restored } =
        message;
      const now = [bytes_done, files_done, bytes_restored, files_restored];
      if (now.join() !== last) lastMove = Date.now();
      last = now.join();
      if (typeof message.percent_done === "number") {
        onProgress?.(message.percent_done);
      }
    };
    const { access } = this;
    const limit = access.uploadLimit
      ? ["--limit-upload", `${access.uploadLimit}`]
      : [];
    const signals = [stalled.signal, ...(this.signal ? [this.signal] : [])];
    try {
      const answer = await this.run(
        [
          ...(folder ? ["env", "--chdir", folder] : []),
          // Everything else on the machine comes first.
          ...["nice", "-n", "19", "ionice", "-c", "3", "restic"],
          // What is on this machine is fast without a second copy.
          ...(access.isRemote ? ["--cleanup-cache"] : ["--no-cache"]),
          ...limit,
          "--json",
          ...command,
        ],
        {
          timeoutMs,
          onLine,
          signal: AbortSignal.any(signals),
          environment: {
            // A line every five seconds is enough to see that it moves.
            RESTIC_PROGRESS_FPS: "0.2",
            // The numbers of disks differ for every snapshot. Without them, folders stay the same.
            RESTIC_FEATURES: "device-id-for-hardlinks=true",
            GOMEMLIMIT: memoryLimit(totalmem()),
            ...access.environment,
            RESTIC_REPOSITORY: access.repository,
          },
        },
      );
      if (answer.code === 127) {
        throw new TargetProblem(
          "other",
          "restic isn't installed on this machine.",
        );
      }
      return { ...answer, messages };
    } catch (error) {
      if (error instanceof TargetProblem) throw error;
      if (this.signal?.aborted) {
        throw new TargetProblem(
          "stopped",
          "It was stopped before it was done.",
        );
      }
      if (stalled.signal.aborted || /took longer/.test(String(error))) {
        throw new TargetProblem(
          "unreachable",
          `"${access.name}" stopped answering. Check its connection.`,
        );
      }
      throw error;
    } finally {
      clearInterval(watching);
    }
  }

  /**
   * A program that was killed leaves its lock behind. Nobody else backs up to this place, and nothing of
   * this process is in the way, so a lock with the name of this machine is always an old one.
   */
  private async clearLocks(): Promise<void> {
    const quick = { timeoutMs: 20 * minutes };
    // Removes those that are old, or whose program on this machine is gone.
    await this.once(["unlock"], quick);
    const { out } = await this.once(["list", "locks", "--no-lock"], quick);
    const ids = out.split("\n").filter((line) => /^[\da-f]{64}$/.test(line));
    for (const id of ids) {
      const lock = await this.once(["cat", "lock", id, "--no-lock"], quick);
      let host: unknown;
      try {
        ({ hostname: host } = JSON.parse(lock.out) as { hostname?: unknown });
      } catch {
        // It has just gone away, or it was half written.
        continue;
      }
      if (host === this.hostname) continue;
      throw new TargetProblem(
        "locked",
        `The computer "${shorten(String(host), 60)}" uses the backups in "${this.access.name}" at the moment. It works again when that is done, or half an hour after that computer has gone.`,
      );
    }
    if (ids.length > 0) await this.once(["unlock", "--remove-all"], quick);
  }

  private problem(code: number, text: string): TargetProblem {
    const { name, hide } = this.access;
    const { kind, words } = explain(code, text, name);
    const detail = shorten(hide(text).replace(/\s+/g, " ").trim(), 500);
    return new TargetProblem(kind, words ?? `restic says: ${detail}`);
  }
}

/** What restic says, in words for people. */
export function explain(
  code: number,
  text: string,
  name: string,
): { kind: TargetProblemKind; words?: string } {
  if (code === 10) {
    return { kind: "missing", words: `There are no backups in "${name}".` };
  }
  if (code === 12) {
    return {
      kind: "password",
      words: `The password in backup.env doesn't open the backups in "${name}". Put the one back that they were made with.`,
    };
  }
  if (code === 11) {
    return {
      kind: "locked",
      words: `Something else uses "${name}". Try again.`,
    };
  }
  if (/already contains keys|already initialized/i.test(text)) {
    return {
      kind: "half-made",
      words: `The place for the backups in "${name}" has only a part of what belongs there. Choose an empty folder, or put the missing files back.`,
    };
  }
  if (
    /no space left|quota.{0,20}exceeded|insufficient storage|disk quota/i.test(
      text,
    )
  ) {
    return {
      kind: "full",
      words: `"${name}" is full. Free some space there, or keep fewer backups.`,
    };
  }
  if (/invalid_grant|token.{0,30}expired|couldn't fetch token/i.test(text)) {
    return {
      kind: "sign-in",
      words: `"${name}" doesn't accept the sign-in any more. Sign in with rclone again, and save the new rclone.conf in Git.`,
    };
  }
  if (/didn't find section in config file/i.test(text)) {
    return {
      kind: "sign-in",
      words: `rclone.conf doesn't have the remote that "${name}" uses. Check the name before the colon in its path.`,
    };
  }
  if (
    /\b(401|403)\b.{0,30}(unauthorized|forbidden)|unexpected.*\b40[13]\b/i.test(
      text,
    )
  ) {
    return {
      kind: "sign-in",
      words: `"${name}" doesn't accept the user and the password. Check them in backup.env.`,
    };
  }
  if (
    /no such host|connection refused|connection reset|network is unreachable|no route to host|i\/o timeout|deadline exceeded|tls handshake|server misbehaving/i.test(
      text,
    )
  ) {
    return {
      kind: "unreachable",
      words: `"${name}" can't be reached. Check the connection of this machine and of the target.`,
    };
  }
  if (
    /input\/output error|read-only file system|transport endpoint/i.test(text)
  ) {
    return {
      kind: "other",
      words: `The disk behind "${name}" has errors or is gone. Check it before you trust it again.`,
    };
  }
  return { kind: "other" };
}

/** Restic takes what it gets, and a small machine has other work to do. Rclone gets as much again. */
export const memoryLimit = (total: number) =>
  `${Math.round(Math.min(Math.max(total / 6, 256 * mib), 2048 * mib) / mib)}MiB`;
const mib = 1024 * 1024;

const requireId = (id: string) => {
  if (!/^[\da-f]{8,64}$/.test(id))
    throw new BackupProblem("That isn't a backup.");
  return id;
};

/** Paths, not patterns. */
const included = (paths: string[]) =>
  paths.flatMap((path) => [
    "--include",
    path.replace(/[\\*?[\]]/g, (sign) => `\\${sign}`),
  ]);

function errorsIn(messages: Message[]): string[] {
  return messages
    .filter((one) => one.message_type === "error")
    .map(({ message, error, item }) => {
      const inner = (error as { message?: unknown } | undefined)?.message;
      const text = String(message ?? inner ?? "Unknown error").trim();
      return typeof item === "string" && item && !text.includes(item)
        ? `${item}: ${text}`
        : text;
    });
}

function parseBackups(json: string): Backup[] {
  const list = JSON.parse(json || "[]") as unknown;
  if (!Array.isArray(list)) return [];
  return list
    .flatMap((one): Backup[] => {
      const { id, time, tags, summary } = one as Record<string, unknown>;
      const names = Array.isArray(tags) ? tags.map(String) : [];
      const item = names.map(itemOf).find(Boolean);
      // Somebody can have put other things there, by hand.
      if (typeof id !== "string" || typeof time !== "string" || !item)
        return [];
      const { total_bytes_processed: bytes, total_files_processed: files } =
        (summary ?? {}) as Record<string, unknown>;
      return [
        {
          ...{ id, item, at: new Date(time).toISOString() },
          isIncomplete: names.includes(incompleteTag),
          ...(typeof bytes === "number" && { bytes }),
          ...(typeof files === "number" && { files }),
        },
      ];
    })
    .sort((a, b) => b.at.localeCompare(a.at));
}
