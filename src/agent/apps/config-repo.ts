import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, readdir, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { composeFile, settingsFile, traefikFile } from "../../config/app.ts";
import type { Run } from "../run.ts";
import { isIn } from "./layout.ts";
import { Queue } from "./queue.ts";
import { type AppChanges, AppProblem } from "./types.ts";

/** An app is a few text files. More than this is a mistake. */
const most = { files: 500, bytes: 20 * 1024 * 1024 };
/** What one Git answers at once. More would be cut off. */
const batchBytes = 2 * 1024 * 1024;
const longestDiff = 100_000;
const main = "refs/heads/main";
/** Git's name for a folder without anything. */
export const emptyTree = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

type Entry = {
  mode: string;
  type: string;
  id: string;
  size: number;
  path: string;
};

/** A bare copy of the config repo. Nothing here ever writes to the real one. */
export class ConfigRepo {
  private readonly options: ConfigRepoOptions;
  private readonly fetches = new Queue();
  /** What `neighbours` has read last, with Git's name for all that the machine had then. */
  private apps?: { folder: string; files: Map<string, Map<string, string>> };

  constructor(options: ConfigRepoOptions) {
    this.options = options;
  }

  /** Gets the newest state of the main branch. */
  fetch(): Promise<void> {
    return this.fetches.run(async () => {
      try {
        await this.fetchOnce();
      } catch (error) {
        // It's only a copy. After a power failure, a new one helps more than any repair.
        if (!/corrupt|bad object|loose object|not a git rep/i.test(`${error}`))
          throw error;
        await rm(this.options.folder, { recursive: true, force: true });
        await this.fetchOnce();
      }
    });
  }

  private async fetchOnce(): Promise<void> {
    const { folder, url } = this.options;
    if (!existsSync(join(folder, "HEAD"))) {
      await mkdir(folder, { recursive: true, mode: 0o700 });
      await this.git(["init", "--quiet", "--bare", "--initial-branch=main"]);
    }
    const options = ["--quiet", "--no-tags", "--no-write-fetch-head"];
    // The plus takes the branch as it is now, even when its history was replaced.
    const { code, error } = await this.start(
      ["fetch", ...options, "--", url, `+${main}:${main}`],
      { timeoutMs: 5 * 60_000 },
    );
    if (code !== 0) throw new AppProblem(whyNoFetch(error));
  }

  /** Removes what a git that was killed has left. Only when none runs any more. */
  async unlock(): Promise<void> {
    const { folder } = this.options;
    if (!existsSync(folder)) return;
    for (const path of await readdir(folder, { recursive: true })) {
      if (path.endsWith(".lock")) await rm(join(folder, path), { force: true });
    }
  }

  /** The newest commit that `fetch` has seen. Undefined before the first time. */
  async head(): Promise<string | undefined> {
    return await this.find(`${main}^{commit}`);
  }

  async requireOnMain(commit: string): Promise<void> {
    if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(commit)) {
      throw new AppProblem("That isn't a version in Git.");
    }
    const { code } = existsSync(this.options.folder)
      ? await this.start(["merge-base", "--is-ancestor", commit, main])
      : { code: 1 };
    if (code !== 0) {
      throw new AppProblem(
        "This version isn't on the main branch, or not any more because its history was replaced. Look again at what Git has now.",
      );
    }
  }

  /** Names what a folder holds at a commit, or undefined when it isn't there. */
  async folderAt(commit: string, path: string): Promise<string | undefined> {
    const id = await this.find(`${commit}:${path}`);
    if (!id) return undefined;
    const type = (await this.git(["cat-file", "-t", id])).trim();
    return type === "tree" ? id : undefined;
  }

  /** The paths of all files in a folder. Empty when this copy doesn't have it. */
  async filesIn(folder: string): Promise<string[]> {
    if (!(await this.has(folder))) return [];
    return (await this.entries(folder)).map(({ path }) => path).sort();
  }

  /** The folders in a folder that have a file with this name, and what names their content. */
  async foldersWith(
    commit: string,
    path: string,
    file: string,
  ): Promise<Map<string, string>> {
    const folder = await this.folderAt(commit, path);
    if (!folder) return new Map();
    const inside = await this.entries(folder);
    const holders = new Set(
      inside.flatMap(({ path, type }) => {
        const [name = "", ...rest] = path.split("/");
        return type === "blob" && rest.join("/") === file ? [name] : [];
      }),
    );
    const top = await this.entries(folder, false);
    return new Map(
      top.flatMap(({ path, type, id }) =>
        type === "tree" && holders.has(path) ? [[path, id]] : [],
      ),
    );
  }

  /** The text of a file at a commit or in a folder, or undefined when it isn't there. */
  async text(within: string, path: string): Promise<string | undefined> {
    const id = await this.find(`${within}:${path}`);
    return id && (await this.git(["cat-file", "blob", id]));
  }

  /** The files that tell how the other apps of a machine use what they share, by their names. */
  async neighbours(
    commit: string,
    machine: string,
    app: string,
  ): Promise<Map<string, Map<string, string>>> {
    const folder = await this.folderAt(commit, machine);
    if (!folder) return new Map();
    if (this.apps?.folder !== folder) {
      const names = await this.foldersWith(commit, machine, composeFile);
      const files = new Map<string, Map<string, string>>();
      for (const [name, id] of names) {
        const texts = new Map<string, string>();
        for (const file of [composeFile, settingsFile, traefikFile]) {
          const text = await this.text(id, file);
          if (text !== undefined) texts.set(file, text);
        }
        files.set(name, texts);
      }
      this.apps = { folder, files };
    }
    return new Map([...this.apps.files].filter(([name]) => name !== app));
  }

  /** The text of each file in a folder, by its path there. */
  async texts(folder: string): Promise<Map<string, string>> {
    const texts = new Map<string, string>();
    for (const { path, id } of await this.safeEntries(folder)) {
      texts.set(path, await this.git(["cat-file", "blob", id]));
    }
    return texts;
  }

  /** The same folder with another text in one of the files at its top, as Git would name it. */
  async withText(folder: string, file: string, text: string): Promise<string> {
    const id = await this.git(["hash-object", "-w", "--stdin"], {
      input: text,
    });
    const top = await this.git(["ls-tree", "-z", folder]);
    const next = top
      .split("\0")
      .map((line) =>
        line.endsWith(`\t${file}`)
          ? line.replace(/ [0-9a-f]+\t/, ` ${id.trim()}\t`)
          : line,
      )
      .join("\0");
    return (await this.git(["mktree", "-z"], { input: next })).trim();
  }

  /** The same for the folder of a machine. An app that is too large doesn't hide the others. */
  async textsBelow(
    folder: string,
  ): Promise<{ texts: Map<string, string>; unreadable: Map<string, string> }> {
    const unreadable = new Map<string, string>();
    const parts = Map.groupBy(
      await this.entries(folder),
      ({ path }) => path.split("/").slice(0, -1)[0] ?? "",
    );
    const wanted = [...parts].flatMap(([app, entries]) => {
      try {
        requireSmall(entries);
        return entries;
      } catch (error) {
        if (!(error instanceof AppProblem)) throw error;
        // Next to the folders is only what belongs to the machine.
        if (app === "") return entries.filter(({ type }) => type === "blob");
        unreadable.set(app, error.message);
        // The others need to know what it's called and where it answers.
        const own = [composeFile, settingsFile, traefikFile];
        return entries.filter(
          ({ path, size }) =>
            own.includes(path.slice(app.length + 1)) && size < batchBytes,
        );
      }
    });
    return { texts: await this.readAll(wanted), unreadable };
  }

  /** Reads many files with one Git, or with a few when they are large. */
  private async readAll(entries: Entry[]): Promise<Map<string, string>> {
    const texts = new Map<string, string>();
    // What ends a file. Nobody can write it into one, because it's another one each time.
    const mark = randomUUID();
    let batch: Entry[] = [];
    const read = async () => {
      if (batch.length === 0) return;
      const out = await this.git(["cat-file", `--batch=${mark}`], {
        input: batch.map(({ id }) => `${id}\n`).join(""),
      });
      const found = out.split(`${mark}\n`).slice(1);
      for (const [index, { path }] of batch.entries()) {
        texts.set(path, found[index]!.replace(/\n$/, ""));
      }
      batch = [];
    };
    let bytes = 0;
    for (const entry of entries) {
      if (bytes + entry.size > batchBytes) {
        await read();
        bytes = 0;
      }
      bytes += entry.size;
      if (entry.size <= batchBytes) batch.push(entry);
      // Something that large is no text that anybody checks.
      else texts.set(entry.path, "");
    }
    await read();
    return texts;
  }

  /** Writes the files of a folder to a place where nothing is. */
  async export(
    folder: string,
    target: string,
    /** What to call it for people. */
    name = "the folder of the app",
  ): Promise<void> {
    const entries = await this.safeEntries(folder);
    await mkdir(target, { recursive: true, mode: 0o755 });
    const index = `${target}.index`;
    const environment = {
      GIT_INDEX_FILE: index,
      GIT_WORK_TREE: target,
      // Files with this name could ask Git to change others while it writes them.
      GIT_ATTR_SOURCE: emptyTree,
    };
    try {
      await this.git(["read-tree", folder], { environment });
      const settings = ["core.autocrlf=false", "core.symlinks=true"];
      await this.git(
        [
          ...["-C", target, ...settings.flatMap((one) => ["-c", one])],
          ...["checkout-index", "--all", "--force"],
        ],
        { environment },
      );
    } finally {
      await rm(index, { force: true });
    }
    // Whoever runs in a container must be able to read them, whatever this service may do by default.
    for (const folder of new Set([".", ...entries.flatMap(foldersOf)])) {
      await chmod(join(target, folder), 0o755);
    }
    const top = await realpath(target);
    for (const { path, mode } of entries) {
      const file = join(target, path);
      if (!(await lstat(file)).isSymbolicLink()) {
        await chmod(file, mode === "100755" ? 0o755 : 0o644);
        continue;
      }
      const leadsTo = await realpath(file).catch(() => undefined);
      if (!leadsTo || !isIn(top, leadsTo)) {
        throw new AppProblem(
          `${path} is a link that leads out of ${name}, or to nothing. Put the file itself there.`,
        );
      }
    }
  }

  /** The files that differ between two folders. */
  async compare(from: string, to: string): Promise<AppChanges["files"]> {
    const all = ["--no-renames", "--no-ext-diff", "--no-textconv"];
    const names = await this.git([
      ...["diff", ...all, "--name-status", "-z", from, to],
    ]);
    const text = await this.git(["diff", ...all, "--no-color", from, to]);
    // Each line inside a diff begins with a sign, so this is always the start of the next file.
    const diffs = text.split(/\n(?=diff --git )/);
    const fields = names.split("\0");
    const files: AppChanges["files"] = [];
    let next = 0;
    for (let i = 0; i + 1 < fields.length; i += 2) {
      const [status, path = ""] = [fields[i], fields[i + 1]];
      const kind =
        status === "A" ? "added" : status === "D" ? "removed" : "changed";
      const whole = diffs[next++] ?? "";
      // A file that became a link has two diffs, one for each kind.
      if (status === "T") next++;
      const start = whole.indexOf("\n@@ ");
      const diff = start < 0 ? "" : whole.slice(start + 1).replace(/\n$/, "");
      const isReadable =
        status !== "T" &&
        diff !== "" &&
        diff.length <= longestDiff &&
        !isEncrypted(path);
      files.push({ path, kind, ...(isReadable && { diff }) });
    }
    return files;
  }

  /** Keeps what is deployed from being cleaned up when the history of the main branch is replaced. */
  async keep(app: string, commit: string | undefined): Promise<void> {
    const reference = `refs/deployed/${app}`;
    // A copy that was made anew may not have it any more.
    if (commit && (await this.find(`${commit}^{commit}`))) {
      await this.git(["update-ref", reference, commit]);
    } else if (existsSync(this.options.folder)) {
      await this.git(["update-ref", "-d", reference]);
    }
  }

  async has(id: string): Promise<boolean> {
    return (await this.find(`${id}^{tree}`)) !== undefined;
  }

  private async safeEntries(folder: string): Promise<Entry[]> {
    const entries = await this.entries(folder);
    requireSmall(entries);
    return entries;
  }

  private async entries(folder: string, deep = true): Promise<Entry[]> {
    const flags = deep ? ["-r", "-l", "-z"] : ["-l", "-z"];
    const out = await this.git(["ls-tree", ...flags, folder]);
    return out
      .split("\0")
      .filter(Boolean)
      .map((line) => {
        const [info = "", path = ""] = splitOnce(line, "\t");
        const [mode = "", type = "", id = "", size] = info.split(/ +/);
        return { mode, type, id, size: Number(size) || 0, path };
      });
  }

  private async find(name: string): Promise<string | undefined> {
    if (!existsSync(this.options.folder)) return undefined;
    const { code, out } = await this.start([
      ...["rev-parse", "--quiet", "--verify", "--end-of-options", name],
    ]);
    return code === 0 ? out.trim() : undefined;
  }

  private async git(
    command: string[],
    options: { environment?: Record<string, string>; input?: string } = {},
  ): Promise<string> {
    const { code, out, error } = await this.start(command, options);
    if (code !== 0) throw new Error(`git ${command[0]}: ${error.trim()}`);
    return out;
  }

  private start(
    command: string[],
    options: {
      environment?: Record<string, string>;
      timeoutMs?: number;
      input?: string;
    } = {},
  ) {
    const { run, folder, url, tokenFile } = this.options;
    return run(["git", `--git-dir=${folder}`, ...command], {
      ...options,
      environment: {
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_TERMINAL_PROMPT: "0",
        GIT_ALLOW_PROTOCOL: "https:file",
        ...(tokenFile && accessWith(tokenFile, url)),
        ...options.environment,
      },
    });
  }
}

export type ConfigRepoOptions = {
  run: Run;
  /** Where the copy is. */
  folder: string;
  /** Its address, without any secret in it. */
  url: string;
  /** Holds a token that can read the repo. Only root can read the file. Missing for a public one. */
  tokenFile?: string;
};

/**
 * Git asks this small script for the password. So the token is in no command, address, setting or
 * environment, and only goes to the host of the repo.
 */
function accessWith(tokenFile: string, url: string): Record<string, string> {
  const file = `'${tokenFile.replaceAll("'", `'\\''`)}'`;
  const origin = URL.canParse(url) ? new URL(url).origin : "";
  return {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `credential.${origin}.helper`,
    GIT_CONFIG_VALUE_0: `!f() { test "$1" = get && echo username=x-access-token && printf 'password=%s\\n' "$(cat ${file})"; }; f`,
  };
}

function whyNoFetch(error: string): string {
  if (/authentication failed|could not read|403|not found/i.test(error)) {
    return "Git refuses to show the config repo to this machine. Its token may have run out, or the repo has moved.";
  }
  if (/couldn't find remote ref/i.test(error)) {
    return "The config repo has no branch called main.";
  }
  if (/corrupt|bad object|loose object|not a git rep/i.test(error)) {
    return `The copy of the config repo is damaged: ${error.trim()}`;
  }
  console.error("Git can't fetch:", error.trim());
  return "This machine can't reach the config repo. Check its connection, and try again.";
}

/** "a" and "a/b" for "a/b/c". */
const foldersOf = ({ path }: Entry) =>
  path
    .split("/")
    .slice(0, -1)
    .map((_, i, names) => names.slice(0, i + 1).join("/"));

const isEncrypted = (path: string) =>
  path === "secrets.env" || path.startsWith("secrets/");

function splitOnce(text: string, sign: string): string[] {
  const at = text.indexOf(sign);
  return at < 0 ? [text] : [text.slice(0, at), text.slice(at + sign.length)];
}

function requireSmall(entries: Entry[]): void {
  const bytes = entries.reduce((sum, { size }) => sum + size, 0);
  if (entries.length > most.files || bytes > most.bytes) {
    throw new AppProblem(
      `The folder of this app is too large. ${most.files} files and ${most.bytes / 1024 / 1024} MB are the most.`,
    );
  }
  const other = entries.find(({ type }) => type !== "blob");
  if (other) {
    throw new AppProblem(
      `${other.path} leads to another repo. Put the files themselves into the folder of the app.`,
    );
  }
}
