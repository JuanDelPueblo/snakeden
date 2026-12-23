import { statfsSync } from "node:fs";
import { totalmem } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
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
  /** Not even a lock can be written there. */
  isReadOnly?: boolean;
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

export const stoppedProblem = () =>
  new TargetProblem("stopped", "It was stopped before it was done.");

type Progress = (part: number) => void;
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
  onProgress?: Progress;
  /** Codes that aren't errors. */
  allowed?: number[];
  /** When it's stopped, it still gets this long to end by itself. */
  graceMs?: number;
  /** How long to wait until nobody else uses the repository in a way that doesn't go with this. */
  patienceMs?: number;
  /** Gets the files that it lists, one by one, because there can be millions. */
  onNode?: (node: Message) => void;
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
/** After half an hour, restic takes a lock for old when nobody has renewed it. */
const patienceMs = 35 * minutes;
/** Restic can stand still for ever when a disk is full, instead of ending. */
const fullMs = minutes;
/** On a backup that has files missing. It's another group for `forget`, so it never replaces a whole one. */
const incompleteTag = "incomplete";
/** Clocks differ a little. */
const futureMs = hours;

export class Restic {
  private readonly run: Run;
  private readonly access: Access;
  private readonly machine: string;
  private readonly signal: AbortSignal | undefined;
  private readonly hostname: string;
  private readonly onWait: () => void;

  constructor(options: {
    run: Run;
    access: Access;
    /** The name of the machine, which the backups carry. */
    machine: string;
    /** The one that restic itself writes into its locks. */
    hostname: string;
    signal?: AbortSignal;
    /** Called when something else has to end first. */
    onWait?: () => void;
  }) {
    this.run = options.run;
    this.access = options.access;
    this.machine = options.machine;
    this.hostname = options.hostname;
    this.signal = options.signal;
    this.onWait = options.onWait ?? (() => {});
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
    const { messages } = await this.call(["init"], {
      timeoutMs: 20 * minutes,
      // What is half made can't be used, and a person would have to clear it away.
      graceMs: minutes / 2,
    });
    const id = messages.find((one) => one.message_type === "initialized")?.id;
    return typeof id === "string" ? id : await this.id();
  }

  /** Removes the locks of programs that are gone, but never one that is in use. */
  async unlock(): Promise<void> {
    await this.once(["unlock"], { timeoutMs: 20 * minutes });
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
    onProgress: Progress,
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
    onProgress?: Progress,
  ): Promise<string | undefined> {
    const { messages, code } = await this.call(
      [
        // It only reads, so nobody has to wait for it, not even a restore.
        ...["check", "--no-lock"],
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
      { timeoutMs: 6 * hours, patienceMs: minutes },
    );
  }

  /** Deletes some backups, whatever their age is. */
  async remove(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    await this.call(["forget", ...ids.map(requireId)], {
      ...{ timeoutMs: 6 * hours, patienceMs: minutes },
    });
  }

  /** Deletes data that no backup needs. It can be interrupted at any moment. */
  async prune(options: { isFull?: boolean } = {}): Promise<void> {
    const command = [
      ...["prune", "--max-unused", "10%"],
      // To put half empty files together takes space first.
      ...(options.isFull ? ["--max-repack-size", "0"] : []),
      ...this.packing(),
    ];
    // While somebody restores, there is no hurry.
    await this.call(command, { patienceMs: minutes });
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

  /** Tells everything that is in a part of a backup, one after the other. */
  async walk(
    backup: string,
    top: string,
    onNode: (node: Message) => void,
  ): Promise<void> {
    await this.call(
      ["ls", "--no-lock", "--recursive", requireId(backup), top],
      { timeoutMs: 24 * hours, onNode },
    );
  }

  /** Writes some paths of a backup into a folder and reads them again to be sure. */
  async restore(
    backup: string,
    /** A folder in the backup that becomes the top. */
    top: string,
    paths: string[],
    to: string,
    onProgress?: Progress,
  ): Promise<{ files: number }> {
    const { messages } = await this.call(
      [
        ...["restore", `${requireId(backup)}:${top}`, "--target", to],
        // Files with holes, such as databases, don't grow to their full size.
        ...["--verify", "--sparse", ...included(paths)],
        ...(this.access.isReadOnly ? ["--no-lock"] : []),
      ],
      { patienceMs: 3 * hours, ...(onProgress && { onProgress }) },
    );
    const problems = errorsIn(messages);
    if (problems.length > 0) throw this.problem(1, problems.join(" "));
    const summary = messages.find((one) => one.message_type === "summary");
    return { files: Number(summary?.files_restored ?? 0) };
  }

  /** Takes out what can't be read any more. The next backup brings back what is still there. */
  async removeDamaged(): Promise<void> {
    await this.call(["repair", "index"]);
    // What is damaged inside is only found by reading it.
    const { messages } = await this.call(["check", "--read-data"], {
      allowed: [0, 1],
    });
    const summary = messages.find((one) => one.message_type === "summary");
    const broken = Array.isArray(summary?.broken_packs)
      ? summary.broken_packs.map(String)
      : [];
    const ids = broken.filter((one) => /^[\da-f]{64}$/.test(one));
    // A command can't be of any length.
    for (let i = 0; i < ids.length; i += 1000) {
      await this.call(["repair", "packs", ...ids.slice(i, i + 1000)], {
        // It puts a copy of them where it runs, which nobody would ever look at.
        folder: this.access.environment.TMPDIR ?? "/tmp",
      });
    }
  }

  /** Makes backups usable again that miss something, as far as that goes. */
  async repairBackups(): Promise<void> {
    const before = new Set((await this.backups()).map(({ id }) => id));
    await this.call(["repair", "snapshots", "--forget"]);
    // Those from which it has taken something are new ones.
    for (const { id, isIncomplete } of await this.backups()) {
      if (!before.has(id) && !isIncomplete) await this.markIncomplete(id);
    }
  }

  /** Large files are faster to delete and to list over a network. */
  private packing(): string[] {
    return this.access.isRemote ? ["--pack-size", "64"] : [];
  }

  private async call(
    command: string[],
    options: CallOptions = {},
  ): Promise<Answer> {
    const deadline = performance.now() + (options.patienceMs ?? patienceMs);
    for (;;) {
      const answer = await this.once(command, options);
      if (answer.code !== 11) return this.judge(answer, options);
      const text = answer.error + answer.out;
      const [, host] = / on (\S+) by /.exec(text) ?? [];
      const { name } = this.access;
      if (host && host !== this.hostname) {
        throw new TargetProblem(
          "locked",
          `The computer "${shorten(host, 60)}" uses the backups in "${name}" at the moment. It works again when that is done, or half an hour after that computer has gone.`,
        );
      }
      await this.unlock();
      if (performance.now() > deadline) {
        const words = `Something else uses "${name}". Try again when it's done.`;
        throw new TargetProblem("locked", words);
      }
      this.onWait();
      await this.pause(2_000);
    }
  }

  private async pause(ms: number): Promise<void> {
    try {
      await sleep(ms, undefined, this.signal && { signal: this.signal });
    } catch {
      throw this.stopped();
    }
  }

  private stopped = stoppedProblem;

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

  private async once(command: string[], options: CallOptions): Promise<Answer> {
    const { folder, timeoutMs = longestRunMs, onProgress, onNode } = options;
    if (this.signal?.aborted) throw this.stopped();
    const messages: Message[] = [];
    const ending = new AbortController();
    let last = "";
    // Somebody can set the clock at any time.
    let lastMove = performance.now();
    let full: { at: number; line: string } | undefined;
    const watching = setInterval(() => {
      const now = performance.now();
      if (now - lastMove > stallMs || (full && now - full.at > fullMs))
        ending.abort();
    }, 5_000);
    const onLine = (line: string) => {
      if (isFull(line)) full ??= { at: performance.now(), line };
      if (!line.startsWith("{")) return;
      let message: Message;
      try {
        message = JSON.parse(line);
      } catch {
        return;
      }
      if (message.message_type !== "status") {
        lastMove = performance.now();
        if (onNode && message.message_type === "node") onNode(message);
        else messages.push(message);
        return;
      }
      const { bytes_done, files_done, bytes_restored, files_restored } =
        message;
      const now = [bytes_done, files_done, bytes_restored, files_restored];
      if (now.join() !== last) lastMove = performance.now();
      last = now.join();
      if (typeof message.percent_done === "number") {
        onProgress?.(message.percent_done);
      }
    };
    const { access } = this;
    const limit = access.uploadLimit
      ? ["--limit-upload", `${access.uploadLimit}`]
      : [];
    let grace: Timer | undefined;
    const stop = () => {
      grace = setTimeout(() => ending.abort(), options.graceMs ?? 0);
    };
    this.signal?.addEventListener("abort", stop, { once: true });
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
          signal: ending.signal,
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
      if (this.signal?.aborted) throw this.stopped();
      if (ending.signal.aborted && full) throw this.problem(1, full.line);
      if (ending.signal.aborted || /took longer/.test(String(error))) {
        throw new TargetProblem(
          "unreachable",
          `"${access.name}" stopped answering. Check its connection.`,
        );
      }
      throw error;
    } finally {
      clearInterval(watching);
      clearTimeout(grace);
      this.signal?.removeEventListener("abort", stop);
    }
  }

  private problem(code: number, text: string): TargetProblem {
    const { name, hide, environment } = this.access;
    const { kind, words } = explain(code, text, name);
    const { TMPDIR: own } = environment;
    if (kind === "full" && own && isOwnDiskFull(text, own)) {
      return new TargetProblem("other", ownDiskFull);
    }
    const detail = shorten(hide(text).replace(/\s+/g, " ").trim(), 500);
    return new TargetProblem(kind, words ?? `restic says: ${detail}`);
  }
}

/** Not the limit of requests, which a service also calls a quota. */
const isFull = (text: string) =>
  /no space left|storage ?quota|insufficient storage|disk quota exceeded/i.test(
    text,
  );

export const fullWords = (name: string) =>
  `"${name}" is full. Free some space there, or keep fewer backups.`;

export const ownDiskFull =
  "The disk of this machine is full. Free some space, and try again.";

/** Restic puts its files together on this machine before it sends them. */
function isOwnDiskFull(text: string, folder: string): boolean {
  if (text.includes(folder)) return true;
  try {
    const { bavail, bsize } = statfsSync(folder);
    return bavail * bsize < 100 * mib;
  } catch {
    return false;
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
  if (/already contains keys|already initialized/i.test(text)) {
    return {
      kind: "half-made",
      words: `The place for the backups in "${name}" has only a part of what belongs there. If it never had a backup, the beginning was interrupted. Then empty the folder. Otherwise put the missing files back.`,
    };
  }
  if (isFull(text)) {
    return {
      kind: "full",
      words: fullWords(name),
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

/** A date in the future says that a clock was wrong, or that it's wrong now. */
export const isFromFuture = ({ at }: { at: string }) =>
  Date.parse(at) > Date.now() + futureMs;

/** Newest first, except that those from the future come last. */
export const byAge = <T extends { at: string }>(backups: T[]): T[] => [
  ...backups.filter((one) => !isFromFuture(one)),
  ...backups.filter(isFromFuture),
];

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
