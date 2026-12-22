import { exists, mkdir, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { Problem } from "../core/drivers.ts";
import {
  bind,
  type Container,
  environmentOf,
  findContainers,
  labels,
  type Mount,
  nameOf,
  output,
  parseImage,
} from "./compose.ts";
import type { Host, Part } from "./types.ts";

/** Something that holds data, and the file in the backup with a copy of it. */
export type Source = { type: "volume" | "bind"; from: string; file: string };

/** Only an update writes this file into its backup. */
export const updateFile = "update.json";
const kept = 5;
const oneHour = 60 * 60 * 1000;

const backupsOf = (folder: string, part: Part) => join(folder, "backups", part);

/** Makes `<folder>/backups/<part>/<time>`. */
export async function newBackupFolder(
  folder: string,
  part: Part,
): Promise<string> {
  const time = new Date().toISOString().replace(/[:.]/g, "-");
  const target = join(backupsOf(folder, part), time);
  await mkdir(backupsOf(folder, part), { recursive: true, mode: 0o700 });
  await mkdir(target, { mode: 0o700 });
  return target;
}

/** Everything in which the containers keep data of their own. */
export function sourcesOf(containers: Container[], folder: string): Source[] {
  const found = new Map<string, Omit<Source, "file">>();
  for (const container of containers) {
    const isPeriphery =
      parseImage(container.Config.Image).name === "komodo-periphery";
    const root =
      environmentOf(container).PERIPHERY_ROOT_DIRECTORY ?? "/etc/komodo";
    for (const mount of container.Mounts) {
      if (!holdsData(mount, folder)) continue;
      // Periphery also sees the folders of the apps, which run on during an update.
      if (
        isPeriphery &&
        (mount.Type === "bind"
          ? !isBelow(mount.Destination, "/config")
          : isBelow(mount.Destination, root))
      ) {
        continue;
      }
      const from = mount.Type === "volume" ? mount.Name! : mount.Source;
      found.set(`${mount.Type} ${from}`, {
        type: mount.Type as Source["type"],
        from,
      });
    }
  }
  // A folder inside another one is in the copy of that one already. Putting it back a second time
  // would fail, because the first time replaces it.
  const all = [...found.values()];
  const outer = all.filter(
    ({ type, from }) =>
      type === "volume" ||
      !all.some(
        (other) =>
          other.type === "bind" &&
          other.from !== from &&
          isBelow(from, other.from),
      ),
  );
  return outer.map((source, index) => ({
    ...source,
    file: `${index + 1}.tar`,
  }));
}

/** Also what other programs of the machine write, and what is the same everywhere. */
const system = [
  ...["/proc", "/sys", "/dev", "/run", "/var/run", "/var/log"],
  ...["/etc/localtime", "/etc/timezone"],
];

function holdsData(mount: Mount, folder: string): boolean {
  if (!mount.RW) return false;
  // Komodo writes its daily backups there.
  if (mount.Destination === "/backups") return false;
  if (mount.Type === "volume") return mount.Name !== undefined;
  return (
    mount.Type === "bind" &&
    // The apps are in there. Only the folders in it that Komodo itself uses are copied.
    !["/", "/etc/komodo"].includes(mount.Source) &&
    !mount.Source.endsWith(".sock") &&
    ![...system, folder].some((path) => isBelow(mount.Source, path))
  );
}

export const isBelow = (path: string, parent: string) =>
  path === parent || path.startsWith(`${parent}/`);

/**
 * The name of a running container outside of the project that writes to the same data. It can't stop
 * for the copy, and going back would take away what it wrote in the meantime.
 */
export async function otherWriter(
  host: Host,
  project: string,
  sources: Source[],
): Promise<string | undefined> {
  const other = (await findContainers(host)).find(
    ({ State, Config, Mounts }) =>
      State.Running &&
      Config.Labels?.[labels.project] !== project &&
      Mounts.some(
        ({ Type, Name, Source, RW }) =>
          RW &&
          sources.some(({ type, from }) =>
            type === "volume"
              ? Type === "volume" && Name === from
              : Type === "bind" && isBelow(Source, from),
          ),
      ),
  );
  return other && nameOf(other);
}

/** Runs a script as root that sees the sources as /from/1.tar and so on, and the backup as /backup. */
async function withSources(
  host: Host,
  image: string,
  target: string,
  sources: Source[],
  script: string,
  { failure, readOnly }: { failure: string; readOnly: boolean },
): Promise<string> {
  const mounts = sources.flatMap(({ type, from, file }) => [
    "--mount",
    type === "bind"
      ? bind(from, `/from/${file}`, readOnly)
      : `type=volume,source=${from},target=/from/${file},volume-nocopy${readOnly ? ",readonly" : ""}`,
  ]);
  // When setup is stopped, its container goes on and would write between the new files.
  const name = `snakeden-copy-${Bun.hash(target).toString(36)}`;
  await host.run(["docker", "rm", "--force", name]);
  return output(
    host,
    [
      ...["docker", "run", "--rm", "--name", name],
      ...["--network", "none", "--user", "0"],
      ...["--entrypoint", "sh", "--pull", "never", ...mounts],
      ...["--mount", bind(target, "/backup")],
      ...[image, "-euc", script, "sh", ...sources.map(({ file }) => file)],
    ],
    failure,
    { timeout: oneHour },
  );
}

/** `image` is one that's on the machine and has a shell and tar. */
export async function checkSpace(
  host: Host,
  image: string,
  target: string,
  sources: Source[],
): Promise<void> {
  if (sources.length === 0) return;
  const out = await withSources(
    host,
    image,
    target,
    sources,
    // The data still changes, so a file can disappear while du counts.
    `(du -skc /from/* 2>/dev/null || true) | tail -n 1; df -Pk /backup | tail -n 1`,
    { failure: "The free space couldn't be checked.", readOnly: true },
  );
  const [size = "", disk = ""] = out.trim().split("\n");
  const needed = parseInt(size, 10) * 1.1 + 100 * 1024;
  const free = Number(disk.trim().split(/\s+/)[3]);
  // Also when one of them isn't a number.
  if (free >= needed) return;
  const gb = (kilobytes: number) =>
    Number.isFinite(kilobytes)
      ? `${(kilobytes / 1024 ** 2).toFixed(1)} GB`
      : "an unknown amount";
  throw new Problem(
    `There isn't enough space for a backup: it needs ${gb(needed)}, and ${gb(free)} is free. Make room.`,
  );
}

/** The containers must be stopped. A copy of a database that runs is worth nothing. */
export async function copySources(
  host: Host,
  image: string,
  target: string,
  sources: Source[],
): Promise<void> {
  if (sources.length === 0) return;
  await withSources(
    host,
    image,
    target,
    sources,
    `umask 077
for file in "$@"; do
  if [ -d "/from/$file" ]; then
    tar -C "/from/$file" --numeric-owner -cf "/backup/$file" .
  else
    tar -C /from --numeric-owner -cf "/backup/$file" "$file"
  fi
  tar -tf "/backup/$file" > /dev/null
done
sync`,
    { failure: "The data couldn't be copied.", readOnly: true },
  );
}

/** Makes every source exactly what it was. It can run again after an interruption. */
export async function putBack(
  host: Host,
  image: string,
  target: string,
  sources: Source[],
): Promise<void> {
  for (const { file } of sources) {
    if (!(await exists(join(target, file)))) {
      throw new Problem(`The backup ${target} has no file ${file}.`);
    }
  }
  if (sources.length === 0) return;
  await withSources(
    host,
    image,
    target,
    sources,
    // Everything is read once before anything is deleted. A file that's mounted alone can't be
    // replaced, only written again.
    `for file in "$@"; do tar -tf "/backup/$file" > /dev/null; done
for file in "$@"; do
  if [ -d "/from/$file" ]; then
    find "/from/$file" -mindepth 1 -delete
    tar -C "/from/$file" --numeric-owner -xpf "/backup/$file"
  else
    mkdir -p /tmp/file
    tar -C /tmp/file --numeric-owner -xpf "/backup/$file"
    cp -p "/tmp/file/$file" "/from/$file"
  fi
done
sync`,
    { failure: "The data couldn't be put back.", readOnly: false },
  );
}

/** Keeps the newest backups of updates. Other backups and unfinished ones stay. */
export async function removeOldBackups(
  folder: string,
  part: Part,
): Promise<void> {
  const parent = backupsOf(folder, part);
  const ofUpdates: string[] = [];
  for (const name of (await readdir(parent)).sort()) {
    const text = await readFile(join(parent, name, updateFile), "utf8").catch(
      () => undefined,
    );
    if (text !== undefined) ofUpdates.push(name);
  }
  for (const name of ofUpdates.slice(0, -kept)) {
    await rm(join(parent, name), { recursive: true, force: true });
  }
}
