import { basename, dirname, join } from "node:path/posix";
import type { Types } from "komodo_client";
import {
  type FolderFacts,
  type FolderJob,
  Problem,
} from "../../core/drivers.ts";
import { type Client, isMissing, isPassing, requestProblem } from "./api.ts";
import { finish, usefulPart } from "./changes.ts";

/**
 * Every helper that the den starts for itself has a name with this start. They aren't apps, so nothing
 * else in this driver shows or counts them.
 */
export const helperPrefix = "snakeden-job-";

/** GNU's programs keep every right and attribute of a file, which the small ones of BusyBox don't. */
const image =
  "debian:trixie-20261218-slim@sha256:faa19aad47c2bab02ff384beff2e98af8a452d6a089015a639b502e123d48979";

const idLabel = "snakeden.job";

/** How a script ends when it refuses its work. */
const refusals = {
  link: 20,
  file: 21,
  mark: 22,
  space: 23,
  mount: 24,
  halfway: 27,
} as const;
const isGone = 25;
const isDifferent = 26;

const common = `
set -euo pipefail

# What is mounted at the folder $1 (with "at") or anywhere inside of it. Nothing here goes into that.
refuse_mounts() {
  local at rest
  while read -r _ _ _ _ at rest; do
    at=\${at//'\\040'/ }
    at=\${at//'\\011'/$'\\t'}
    at=\${at//'\\012'/$'\\n'}
    at=\${at//'\\134'/\\\\}
    if [ "$2" = at ] && [ "$at" = "$1" ]; then exit ${refusals.mount}; fi
    if [[ "$at" == "$1"/* ]]; then exit ${refusals.mount}; fi
  done < /proc/self/mountinfo
}

# Whether the file $1 is a normal one that says exactly $2.
says() {
  [ -f "$1" ] && [ ! -L "$1" ] && [ "$(head -c 300 -- "$1")" = "$2" ]
}

# Writes $2 into the file $1 so that it is there as a whole or not at all, also after a power cut.
note() {
  rm -f -- "$1.new"
  printf '%s\\n' "$2" > "$1.new"
  sync -- "$1.new"
  mv -T -- "$1.new" "$1"
  sync -- "$(dirname -- "$1")"
}

free_in() {
  df -B1 --output=avail -- "$1" | tail -n 1 | tr -d ' '
}

# Something may delete a file while this counts. That changes the result only a little.
used_in() {
  { du -sB1 -- "$1" || true; } | cut -f 1
}

report() {
  printf 'snakeden %s %s\\n' "$(used_in "$1")" "$(free_in "$1")"
}
`;

/** Sees the folder's own parent as /parent. The arguments are the folders to make in it. */
const make = `${common}
cd /parent
own="./$NAME"
[ ! -L "$own" ] || exit ${refusals.link}
[ -e "$own" ] || mkdir -- "$own"
[ -d "$own" ] || exit ${refusals.file}
if [ -e "$own/.snakeden" ] || [ -L "$own/.snakeden" ]; then
  says "$own/.snakeden" "$MARK" || exit ${refusals.mark}
else
  other=$(find "$own" -mindepth 1 -maxdepth 1 ! -name .snakeden.new ! -name .zfs -print -quit)
  [ -z "$other" ] || exit ${refusals.mark}
  note "$own/.snakeden" "$MARK"
fi

# Whoever changed the owner of a folder had a reason for it.
give() {
  if [ -n "$OWNER" ] && [ "$(stat -c %u:%g -- "$1")" = 0:0 ]; then
    chown -- "$OWNER" "$1"
  fi
}
[ $# -gt 0 ] || give "$own"
for folder in "$@"; do
  at=$own
  IFS=/ read -ra parts <<< "$folder"
  for part in "\${parts[@]}"; do
    at="$at/$part"
    [ ! -L "$at" ] || exit ${refusals.link}
    [ -e "$at" ] || mkdir -- "$at"
    [ -d "$at" ] || exit ${refusals.file}
  done
  give "$at"
done
report "$own"
`;

/** Sees the folder as /folder. */
const measure = `${common}
[ -d /folder ] || exit ${isGone}
report /folder
`;

/** Sees the folder's own parent as /parent. The mark is the last thing to go. */
const remove = `${common}
cd /parent
own="./$NAME"
trash="./.snakeden-delete-$MARK"

empty_trash() {
  [ ! -L "$trash" ] || exit ${refusals.link}
  [ -d "$trash" ] || exit ${refusals.file}
  if ! says "$trash/.snakeden" "$MARK"; then
    # The mark is gone only when everything else is.
    [ -z "$(find "$trash" -mindepth 1 -print -quit)" ] || exit ${refusals.mark}
  fi
  refuse_mounts "/parent/\${trash#./}" at
  find "$trash" -mindepth 1 -maxdepth 1 ! -name .snakeden -exec rm -rf --one-file-system -- {} +
  rm -f -- "$trash/.snakeden"
  rmdir -- "$trash"
}

# What an earlier try has left.
if [ -e "$trash" ] || [ -L "$trash" ]; then empty_trash; fi
[ ! -L "$own" ] || exit ${refusals.link}
if [ -e "$own" ]; then
  [ -d "$own" ] || exit ${refusals.file}
  says "$own/.snakeden" "$MARK" || exit ${refusals.mark}
  refuse_mounts "/parent/$NAME" at
  mv -T -- "$own" "$trash"
  sync -- .
  empty_trash
fi
printf 'snakeden 0 %s\\n' "$(free_in .)"
`;

/**
 * Sees the folder as /to and the copy as /from. Everything of its own is in .snakeden-copy, next to the
 * files, so that it can swap them by renaming:
 *
 *   new       the whole copy
 *   complete  the id of the job, once the copy is compared with the original
 *   old       the files from before
 *   cleared   all of those are in there
 *
 * .snakeden-restored has the id of the last job that was done.
 */
const copyBack = `${common}
[ -d /from ] && [ -d /to ] || exit ${isGone}
work=/to/.snakeden-copy
done=/to/.snakeden-restored
[ ! -L "$work" ] && [ ! -L "$done" ] || exit ${refusals.link}
# A folder that is a mount of its own can't be renamed.
refuse_mounts /to inside

# Everything in the folder $1 besides the den's own files.
files_in() {
  find "$1" -mindepth 1 -maxdepth 1 ! -name .zfs ! -name .snakeden ! -name .snakeden.new \\
    ! -name .snakeden-copy ! -name .snakeden-restored ! -name .snakeden-restored.new -print0
}

# One line for each file and folder below $1: what it is, whose it is, its rights and its size.
list() {
  (
    cd "$1"
    find . -mindepth 1 \\( -path ./.zfs -o -path ./.snakeden -o -path ./.snakeden.new \\
      -o -path ./.snakeden-copy -o -path ./.snakeden-restored -o -path ./.snakeden-restored.new \\) -prune \\
      -o -type d -printf '%P\\t%y\\t%U:%G\\t%m\\0' \\
      -o -printf '%P\\t%y\\t%U:%G\\t%m\\t%s\\t%l\\0'
  ) | sort -z
}

# Every step can be repeated, so this also goes on with a swap that was cut off.
swap() {
  mkdir -p -- "$work/old"
  if [ ! -e "$work/cleared" ]; then
    files_in /to | while IFS= read -r -d '' one; do
      mv -T -- "$one" "$work/old/\${one##*/}"
    done
    note "$work/cleared" yes
  fi
  files_in "$work/new" | while IFS= read -r -d '' one; do
    mv -T -- "$one" "/to/\${one##*/}"
  done
  chown --reference="$work/new" -- /to
  chmod --reference="$work/new" -- /to
  sync -f -- /to
  note "$done" "$(cat -- "$work/complete")"
}

if [ -e "$work" ]; then
  [ -d "$work" ] || exit ${refusals.file}
  # Without this note, nothing of the app was touched yet. After the swap, there's nothing left to do.
  if [ -f "$work/complete" ] && ! says "$done" "$(cat -- "$work/complete")"; then swap; fi
  rm -f -- "$work/complete"
  rm -rf --one-file-system -- "$work"
fi
if says "$done" "$ID"; then
  report /to
  exit 0
fi

need=$(du -sB1 -- /from | cut -f 1)
# A little more than it takes, because the folder must never be full.
[ "$(free_in /to)" -gt "$((need + need / 50 + 64 * 1024 * 1024))" ] || exit ${refusals.space}
mkdir -m 700 -- "$work"
mkdir -- "$work/new"
export TMPDIR="$work"
files_in /from | xargs -0 -r cp -a --reflink=auto -t "$work/new" --
chown --reference=/from -- "$work/new"
chmod --reference=/from -- "$work/new"
list /from > "$work/original"
list "$work/new" > "$work/copy"
if ! cmp -s -- "$work/original" "$work/copy"; then
  rm -rf --one-file-system -- "$work"
  exit ${isDifferent}
fi
sync -f -- /to
note "$work/complete" "$ID"
swap
rm -f -- "$work/complete"
rm -rf --one-file-system -- "$work"
report /to
`;

/** Sees the folder as /to, and takes away what a copy that isn't complete has left there. */
const stopCopy = `${common}
[ -d /to ] || exit ${isGone}
work=/to/.snakeden-copy
done=/to/.snakeden-restored
[ ! -L "$work" ] && [ ! -L "$done" ] || exit ${refusals.link}
if [ -f "$work/complete" ] && ! says "$done" "$(cat -- "$work/complete")"; then
  exit ${refusals.halfway}
fi
if [ -e "$work" ]; then
  [ -d "$work" ] || exit ${refusals.file}
  rm -f -- "$work/complete"
  rm -rf --one-file-system -- "$work"
fi
if says "$done" "$ID"; then echo 'snakeden replaced'; else echo 'snakeden untouched'; fi
`;

/** The last one is only for \`stopCopy\` of \`AppInstalls\`. */
export type Task = FolderJob | { kind: "stop-copy"; path: string };

type Bind = {
  source: string;
  target: string;
  isReadOnly?: true;
  mayBeMissing?: true;
};
type Work = {
  script: string;
  capabilities: string[];
  binds: Bind[];
  values?: Record<string, string>;
  names?: string[];
};

const systemFolder =
  /^\/(bin|boot|dev|etc|lib|lib32|lib64|proc|run|sbin|sys|usr)(\/|$)/;

/** The one spelling of a folder. Anything that isn't plainly a folder for data is refused. */
export function checkFolder(path: string): string {
  const folder = path.replace(/(?<=.)\/+$/, "");
  const isPlain =
    folder.startsWith("/") &&
    join(folder) === folder &&
    !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(folder) &&
    dirname(folder) !== "/" &&
    folder !== "/" &&
    !systemFolder.test(folder);
  if (isPlain) return folder;
  throw new Problem(
    `${path} can't be a folder for data. Choose one inside of another folder, such as /srv/apps/films.`,
    409,
  );
}

function checked(value: string, pattern: RegExp): string {
  if (pattern.test(value)) return value;
  throw new Problem("The den asked for work that it can't do itself.", 500);
}

const markPattern = /^[\w-]{1,100}$/;

/** What a job sees and does. Everything that differs goes in as a mount or a value, never as code. */
function workOf(id: string, job: Task): Work {
  const path = checkFolder(job.path);
  const parent: Bind = { source: dirname(path), target: "/parent" };
  const NAME = basename(path);
  switch (job.kind) {
    case "make":
      return {
        script: make,
        // For the owner of the folders, and for folders that already belong to someone.
        capabilities: ["CHOWN", "DAC_OVERRIDE", "FOWNER"],
        binds: [{ ...parent, mayBeMissing: true }],
        values: {
          NAME,
          MARK: checked(job.mark, markPattern),
          OWNER: checked(job.owner ?? "", /^(\d{1,10}(:\d{1,10})?)?$/),
        },
        names: job.folders.map((folder) =>
          checked(
            folder,
            /^(?!\.{1,2}(\/|$))[^/\p{Cc}]+(\/(?!\.{1,2}(\/|$))[^/\p{Cc}]+)*$/u,
          ),
        ),
      };
    case "measure":
      return {
        script: measure,
        capabilities: ["DAC_READ_SEARCH"],
        binds: [{ source: path, target: "/folder", isReadOnly: true }],
      };
    case "copy-back": {
      const from = checkFolder(job.from);
      if (isInside(from, path) || isInside(path, from)) {
        throw new Problem("A folder can't be copied into itself.", 409);
      }
      return {
        script: copyBack,
        // The owner, the rights and the attributes of files that belong to others.
        capabilities: ["CHOWN", "DAC_OVERRIDE", "FOWNER", "FSETID", "SETFCAP"],
        binds: [
          { source: path, target: "/to" },
          { source: from, target: "/from", isReadOnly: true },
        ],
        values: { ID: checked(id, markPattern) },
      };
    }
    case "delete":
      return {
        script: remove,
        capabilities: ["DAC_OVERRIDE", "FOWNER"],
        binds: [parent],
        values: { NAME, MARK: checked(job.mark, markPattern) },
      };
    case "stop-copy":
      return {
        script: stopCopy,
        capabilities: ["DAC_OVERRIDE", "FOWNER"],
        binds: [{ source: path, target: "/to" }],
        values: { ID: checked(id, markPattern) },
      };
  }
}

/** Compares whole names, so that /srv/film isn't inside of /srv/films. */
export const isInside = (path: string, folder: string): boolean =>
  `${path.replace(/\/+$/, "")}/`.startsWith(`${folder.replace(/\/+$/, "")}/`);

/** The Compose file of a job. JSON is YAML too, and leaves no doubt about where a value ends. */
export function jobFile(id: string, job: Task): string {
  const {
    script,
    capabilities,
    binds,
    values = {},
    names = [],
  } = workOf(id, job);
  const service = {
    image,
    user: "0:0",
    init: true,
    restart: "no",
    network_mode: "none",
    read_only: true,
    cap_drop: ["ALL"],
    cap_add: capabilities,
    security_opt: ["no-new-privileges:true"],
    // Its result is in its log, whatever the machine does with other logs.
    logging: { driver: "json-file" },
    labels: { [idLabel]: checked(id, markPattern) },
    environment: values,
    command: ["bash", "-c", script, "job", ...names],
    volumes: binds.map(({ source, target, isReadOnly, mayBeMissing }) => ({
      type: "bind",
      source,
      target,
      read_only: isReadOnly ?? false,
      bind: { create_host_path: mayBeMissing ?? false },
    })),
  };
  return JSON.stringify({ services: { job: service } }, null, 1) //
    .replaceAll("$", "$$$$");
}

const missingFolder = /bind source path does not exist: (.+)$/im;
/** What a program ends with when somebody stops it. */
const cutOff = [130, 137, 143];
const longestJob = 12 * 60 * 60_000;
const longestSilence = 3 * 60_000;

export type JobServer = {
  /** The den's id of the machine. */
  machineId: string;
  /** Komodo's id of it. */
  id: string;
};

/** Does work with the files of apps, one piece at a time for each folder. */
export function folderJobs(
  client: Client,
  /** Everything on the machine that has the folder open now. */
  usersOf: (server: JobServer, path: string) => Promise<string[]>,
) {
  const running = new Map<
    string,
    { id: string; kind: Task["kind"]; result: Promise<string> }
  >();

  /** Resolves to what the job said at its end. */
  async function run(
    server: JobServer,
    id: string,
    job: Task,
  ): Promise<string> {
    const path = checkFolder(job.path);
    const name = nameOf(server.machineId, path);
    const file = jobFile(id, job);
    const other = running.get(name);
    if (other) {
      // Two people can look at the same time at how much there is.
      const isSame =
        other.kind === job.kind && (other.id === id || job.kind === "measure");
      if (isSame) return other.result;
      throw stillWorking(path);
    }
    const result = work(server, name, id, { ...job, path }, file);
    running.set(name, { id, kind: job.kind, result });
    try {
      return await result;
    } finally {
      running.delete(name);
    }
  }

  async function work(
    server: JobServer,
    name: string,
    id: string,
    job: Task,
    file: string,
  ): Promise<string> {
    const found = await findHelper(client, name);
    if (found) {
      const state = await stateOf(client, server.id, name);
      const isRunning = state ? isActive(state) : await isBusy(client, name);
      const isSame = job.kind !== "stop-copy" && idIn(found) === id;
      if (isRunning && !isSame) throw stillWorking(job.path);
      // One that failed runs again. What it did so far doesn't stand in the way of the same work.
      const isDone = state?.Status === "exited" && state.ExitCode === 0;
      if (isRunning || (isDone && isSame)) return end(server, name, job);
      await removeHelper(client, name);
    }

    await createHelper(client, server.id, name, file);
    if (job.kind === "copy-back" || job.kind === "delete") {
      // Making the helper has just renewed what Komodo knows about the machine.
      const users = await usersOf(server, job.path).catch(async (error) => {
        await removeHelper(client, name).catch(() => {});
        throw error;
      });
      if (users.length > 0) {
        await removeHelper(client, name);
        throw new Problem(
          `${users.join(", ")} still ${users.length === 1 ? "uses" : "use"} ${job.path}. Stop that first.`,
          409,
        );
      }
    }
    try {
      await finish(client, () =>
        client.execute("DeployStack", { stack: name, auto_pull: false }),
      );
    } catch (error) {
      const text = error instanceof Error ? error.message : "";
      // Without an answer it may run by now, so the next try has to look first.
      if (error instanceof Problem && error.status === 504) throw error;
      await removeHelper(client, name).catch(() => {});
      const missing = missingFolder.exec(text)?.[1];
      if (!missing) throw error;
      // The folder can't be there either when the one around it isn't.
      if (job.kind === "delete") return "0 0";
      throw gone(missing);
    }
    return end(server, name, job);
  }

  /** Waits for a job, reads what it found and takes it away. */
  async function end(
    server: JobServer,
    name: string,
    job: Task,
  ): Promise<string> {
    const container = containerOf(name);
    const start = Date.now();
    let answeredAt = start;
    let state: Types.ContainerState | undefined;
    for (;;) {
      try {
        state = await stateOf(client, server.id, name);
        const isRunning = state ? isActive(state) : await isBusy(client, name);
        answeredAt = Date.now();
        if (!isRunning) break;
      } catch (error) {
        const silent = Date.now() - answeredAt;
        if (!isPassing(error) || silent > longestSilence) {
          throw requestProblem(error);
        }
      }
      if (Date.now() - start > longestJob) {
        throw new Problem(
          `The work on ${job.path} takes too long. Look at ${name} in Komodo.`,
        );
      }
      await Bun.sleep(Math.min(3000, 250 + (Date.now() - start) / 20));
    }
    const log = await client
      .read("GetContainerLog", { server: server.id, container, tail: 50 })
      .catch(() => undefined);
    await removeHelper(client, name).catch(() => {
      // The next start of the den takes it away.
    });
    const code = state?.ExitCode;
    if (code !== 0) throw jobProblem(job, code, log?.stderr ?? "");
    const [, result] = /^snakeden (.+)$/m.exec(log?.stdout ?? "") ?? [];
    if (result) return result;
    throw new Problem(
      `The work on ${job.path} is done, but nobody can read its result. Try again.`,
    );
  }

  return {
    async run(
      server: JobServer,
      id: string,
      job: FolderJob,
    ): Promise<FolderFacts> {
      const [used, free] = (await run(server, id, job)).split(" ");
      return { usedBytes: Number(used), freeBytes: Number(free) };
    },
    async stopCopy(server: JobServer, id: string, path: string) {
      const result = await run(server, id, { kind: "stop-copy", path });
      return result === "replaced" ? "replaced" : "untouched";
    },
    /** Takes away what an earlier den has left. Work that still runs stays, because someone may ask for it. */
    async tidy(): Promise<void> {
      const stacks = await client.read("ListStacks", { limit: 0 });
      for (const { name, info } of stacks) {
        if (!name.startsWith(helperPrefix) || running.has(name)) continue;
        const state = await stateOf(client, info.server_id, name);
        const isRunning = state ? isActive(state) : await isBusy(client, name);
        if (!isRunning && !running.has(name)) await removeHelper(client, name);
      }
    },
  };
}

const containerOf = (name: string) => `${name}-job-1`;

/** The same folder always has the same name, also for the next den. */
export const nameOf = (machineId: string, path: string): string =>
  helperPrefix +
  new Bun.CryptoHasher("sha256")
    .update(`${machineId}\n${path}`)
    .digest("hex")
    .slice(0, 12);

const isActive = ({ Status }: Types.ContainerState) =>
  Status === "running" || Status === "paused" || Status === "restarting";

/** Undefined when there is no container. */
async function stateOf(client: Client, server: string, name: string) {
  try {
    const { State } = await client.read("InspectContainer", {
      server,
      container: containerOf(name),
    });
    return State ?? {};
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

/** While Komodo is just starting it, there's no container yet. */
async function isBusy(client: Client, name: string): Promise<boolean> {
  const { deploying } = await client.read("GetStackActionState", {
    stack: name,
  });
  return deploying;
}

async function findHelper(client: Client, name: string) {
  const stacks = await client.read("ListStacks", { limit: 0 });
  if (!stacks.some((one) => one.name === name)) return undefined;
  return client.read("GetStack", { stack: name });
}

const idIn = ({ config }: Types.Stack): string | undefined =>
  new RegExp(`"${RegExp.escape(idLabel)}":\\s*"([\\w-]+)"`).exec(
    config?.file_contents ?? "",
  )?.[1];

export async function createHelper(
  client: Client,
  server: string,
  name: string,
  file_contents: string,
): Promise<void> {
  try {
    await client.write("CreateStack", {
      name,
      config: {
        server_id: server,
        file_contents,
        // A name in double brackets would become a stored password.
        skip_secret_interp: true,
        auto_pull: false,
        poll_for_updates: false,
        send_alerts: false,
      },
    });
  } catch (error) {
    throw requestProblem(error);
  }
}

export async function removeHelper(client: Client, name: string) {
  // Komodo forgets it even when it can't take the container away, so this comes first.
  await finish(client, () =>
    client.execute("DestroyStack", { stack: name, services: [] }),
  );
  await client.write("DeleteStack", { id: name });
}

const stillWorking = (path: string) =>
  new Problem(
    `SnakeDen still works with the files in ${path}. Try again when that's done.`,
    409,
  );

const gone = (path: string) =>
  new Problem(`The folder ${path} isn't there anymore.`, 404);

function jobProblem(
  job: Task,
  code: number | undefined,
  said: string,
): Problem {
  const { path, kind } = job;
  switch (code) {
    case refusals.link:
      return new Problem(
        `${path} has a link where a folder should be, so SnakeDen doesn't touch it.`,
        409,
      );
    case refusals.file:
      return new Problem(
        `${path} has a file where a folder should be, so SnakeDen doesn't touch it.`,
        409,
      );
    case refusals.mark:
      return new Problem(
        kind === "make"
          ? `There's something else in ${path} already. Choose another name or another place.`
          : `${path} doesn't have the mark of this app, so nothing in it was deleted.`,
        409,
      );
    case refusals.space:
      return new Problem(
        "There isn't enough free space for a second copy of the data. Free some up and try again.",
        409,
      );
    case refusals.mount:
      return new Problem(
        `Another disk or share is connected to a folder in ${path}, so SnakeDen doesn't touch it.`,
        409,
      );
    case refusals.halfway:
      return new Problem(
        `The files in ${path} are being replaced and not all of them are in place. Only going on helps now.`,
        409,
      );
    case isGone:
      return gone(path);
    case isDifferent:
      return new Problem(
        "The copy of the data didn't turn out like the original, so nothing was changed. Try again.",
      );
  }
  if (code === undefined || cutOff.includes(code)) {
    return new Problem(`The work on ${path} was cut off. Try again.`);
  }
  const reason = usefulPart(said);
  return new Problem(
    `SnakeDen couldn't finish its work on ${path}. ${reason ? `The machine says: ${reason}` : "Try again."}`,
  );
}
