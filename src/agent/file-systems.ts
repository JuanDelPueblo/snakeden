import { readFile } from "node:fs/promises";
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
};

export async function readFileSystems(
  options: FileSystemsOptions,
  /** The pools that are reported as such. Their space would count twice. */
  pools: string[],
): Promise<FileSystemReport[]> {
  // Those of the first process, because a service can have a view of its own.
  const mounts = await (
    options.readMounts ?? (() => readFile("/proc/1/mountinfo", "utf8"))
  )();
  const chosen = chooseMounts(mounts, new Set(pools));
  const usages = await Promise.all(
    chosen.map(({ path }) =>
      readUsage(options.run, path).catch((error: unknown) => {
        console.error(`Couldn't read how full ${path} is:`, error);
        return undefined;
      }),
    ),
  );
  return chosen.flatMap(({ path, readOnly }, i) => {
    const usage = usages[i];
    if (!usage) return [];
    return { path: path === "/sysroot" ? "/" : path, usage, readOnly };
  });
}

/** Each file system once, at the place where people would look for it. */
export function chooseMounts(
  mountinfo: string,
  pools: Set<string> = new Set(),
): { path: string; readOnly: boolean }[] {
  // A later mount hides an earlier one at the same place.
  const visible = new Map<string, Mount>();
  for (const line of mountinfo.split("\n")) {
    const mount = parseMount(line);
    if (mount) visible.set(mount.path, mount);
  }
  const groups = Map.groupBy(
    [...visible.values()].filter(
      ({ type, path }) => local.test(type) && !notForPeople.test(`${path}/`),
    ),
    ({ type, source, device }) =>
      // All datasets of a pool share its space.
      type === "zfs" ? `zfs ${source.split("/")[0]}` : device,
  );
  return [...groups.values()].flatMap((mounts) => {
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
      path: best.path,
      // On an image, /sysroot can't be written to but /var on the same file system can.
      readOnly: mounts.every((mount) => mount.readOnly),
    };
  });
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

/** In a process of its own, because a broken disk can stop whoever asks for good. */
async function readUsage(
  run: Run,
  path: string,
): Promise<FileSystemReport["usage"] | undefined> {
  const { out } = await run(["stat", "-f", "-c", "%S %b %f %a", "--", path], {
    timeoutMs: 5_000,
  });
  const [size = 0, blocks = 0, free = 0, available = 0] = out
    .trim()
    .split(" ")
    .map(Number);
  if (!(blocks > 0)) return undefined;
  const used = blocks - free;
  // As df does it: what is kept for root is neither used nor available.
  return { usedBytes: used * size, totalBytes: (used + available) * size };
}
