import { readdir, readFile, realpath } from "node:fs/promises";
import { basename } from "node:path";
import type { Block } from "./disks.ts";
import { readSpace } from "./disk-space.ts";
import type { FileSystemReport } from "./protocol.ts";
import type { Run } from "./run.ts";

type Mount = {
  /** The number of the file system in Linux. The same one can be mounted in several places. */
  device: string;
  /** Which folder of the file system is mounted. */
  folder: string;
  path: string;
  type: string;
  source: string;
  readOnly: boolean;
};

/** Those that keep data on disks of this machine. Whatever isn't here is a view, memory or a network. */
const local =
  /^(ext[234]|xfs|btrfs|f2fs|jfs|nilfs2|reiserfs|bcachefs|zfs|exfat|vfat|ntfs3?|fuseblk|hfsplus)$/;
const notForPeople =
  /^\/(boot\/efi|efi|snap|var\/(snap|lib\/(docker|containers|containerd|snapd|kubelet))\/.*|run\/(?!media\/).*)(\/|$)/;

export type FileSystemsOptions = {
  run: Run;
  readMounts?: () => Promise<string>;
  blocks?: Block[];
  resolve?: (path: string) => Promise<string>;
  listDevices?: (path: string) => Promise<string[]>;
};

/** A Btrfs mount names just one member. Linux lists the rest under its file system ID. */
async function btrfsGroups(list: (path: string) => Promise<string[]>) {
  const root = "/sys/fs/btrfs";
  const ids = await list(root).catch(() => []);
  return Promise.all(
    ids
      .filter((id) => /^[0-9a-f-]{36}$/i.test(id))
      .map((id) => list(`${root}/${id}/devices`).catch(() => [] as string[])),
  );
}

/** The kernel's device number also works when the mount source is an alias such as /dev/root. */
async function deviceName(
  { device, source }: Mount,
  resolve: (path: string) => Promise<string>,
) {
  if (/^[1-9]\d*:\d+$/.test(device)) {
    const path = await resolve(`/sys/dev/block/${device}`).catch(
      () => undefined,
    );
    if (path) return basename(path);
  }
  if (!source.startsWith("/dev/")) return;
  const path = await resolve(source).catch(() => source);
  if (/^\/dev\/[^/]+$/.test(path)) return basename(path);
}

export async function readFileSystems(
  options: FileSystemsOptions,
  /** The pools that are reported as such. Their space would count twice. */
  pools: string[],
): Promise<{
  fileSystems: FileSystemReport[];
  poolMounts: Map<string, string>;
}> {
  // Those of the first process, because a service can have a view of its own.
  const mounts = await (
    options.readMounts ?? (() => readFile("/proc/1/mountinfo", "utf8"))
  )();
  const { chosen, poolMounts } = chooseMounts(mounts, new Set(pools));
  const { blocks = [], resolve = realpath } = options;
  // The system image links /mnt to /var/mnt. Shares use the shorter path.
  const linked =
    mounts.includes(" /var/mnt/") &&
    (await resolve("/mnt").catch(() => undefined)) === "/var/mnt";
  const shownPath = (path: string) =>
    linked && path.startsWith("/var/mnt/") ? path.slice("/var".length) : path;
  for (const [pool, path] of poolMounts) poolMounts.set(pool, shownPath(path));
  const btrfs =
    blocks.length && chosen.some(({ type }) => type === "btrfs")
      ? await btrfsGroups(options.listDevices ?? readdir)
      : [];
  const systems = await Promise.all(
    chosen.map(async (mount) => {
      const { path, type, readOnly } = mount;
      const usage = await readSpace(options.run, path).catch(
        (error: unknown) => {
          console.error(`Couldn't read how full ${path} is:`, error);
          return undefined;
        },
      );
      if (!usage) return [];
      const name =
        blocks.length && type !== "zfs"
          ? await deviceName(mount, resolve)
          : undefined;
      // A mapped volume can appear below several disks in the block device tree.
      const members =
        type === "btrfs" && name
          ? btrfs.find((group) => group.includes(name))
          : undefined;
      const names = members ?? (name ? [name] : []);
      const diskIds = blocks
        .filter((block) =>
          names.some((one) => block.name === one || block.parts.includes(one)),
        )
        .map(({ id }) => id);
      return [
        {
          path: path === "/sysroot" ? "/" : shownPath(path),
          fsType: type,
          usage,
          readOnly,
          ...(diskIds.length && { device: name, diskIds }),
        },
      ];
    }),
  );
  return { fileSystems: systems.flat(), poolMounts };
}

/** Each file system once, at the place where people would look for it. */
export function chooseMounts(
  mountinfo: string,
  pools: Set<string> = new Set(),
) {
  // A later mount hides an earlier one at the same place.
  const visible = new Map<string, Mount>();
  for (const line of mountinfo.split("\n")) {
    const mount = parseMount(line);
    if (mount) visible.set(mount.path, mount);
  }
  const poolMounts = new Map<string, string>();
  for (const { type, source, folder, path } of visible.values()) {
    if (type === "zfs" && folder === "/" && pools.has(source)) {
      poolMounts.set(source, path);
    }
  }
  const groups = Map.groupBy(
    [...visible.values()].filter(
      ({ type, path }) => local.test(type) && !notForPeople.test(`${path}/`),
    ),
    ({ type, source, device }) =>
      // All datasets of a pool share its space.
      type === "zfs" ? `zfs ${source.split("/")[0]}` : device,
  );
  const chosen = [...groups.values()].flatMap((mounts) => {
    const { type, source } = mounts[0]!;
    if (type === "zfs" && pools.has(source.split("/")[0]!)) return [];
    // Btrfs and ZFS often have only parts of themselves mounted. For the others that's a bind mount.
    const whole = mounts.filter(
      (mount) => mount.folder === "/" || type === "btrfs",
    );
    if (whole.length === 0) return [];
    const best = whole.toSorted(
      (a, b) =>
        // On an image, the system in / is only a view of /sysroot.
        Number(isSystem(b)) - Number(isSystem(a)) ||
        a.path.length - b.path.length ||
        a.path.localeCompare(b.path),
    )[0]!;
    return {
      ...best,
      // On an image, /sysroot can't be written to but /var on the same file system can.
      readOnly: mounts.every((mount) => mount.readOnly),
    };
  });
  return { chosen, poolMounts };
}

const isSystem = ({ path }: Mount) => path === "/" || path === "/sysroot";

/** proc_pid_mountinfo(5) */
function parseMount(line: string): Mount | undefined {
  const [left = "", right = ""] = line.split(" - ");
  const [, , device, folder, path, flags] = left.split(" ");
  const [type, source, superFlags] = right.split(" ");
  if (!device || !folder || !path || !flags || !type) return undefined;
  return {
    device,
    folder: unescape(folder),
    path: unescape(path),
    type,
    source: unescape(source ?? ""),
    readOnly: [flags, superFlags ?? ""].some((one) =>
      one.split(",").includes("ro"),
    ),
  };
}

/** A space is written as "\040". */
const unescape = (text: string) =>
  text.replace(/\\([0-7]{3})/g, (_, code: string) =>
    String.fromCharCode(Number.parseInt(code, 8)),
  );
