import { createHash } from "node:crypto";
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statfsSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { finished } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";
import {
  describeDiskSize,
  describeLeastSize,
  diskSizeText,
  wholeGigabytes,
} from "../../config/disk-size.ts";
import { findImage, type VmImage } from "../../config/vm-images.ts";
import type { Machine } from "../../config/machine.ts";
import type { Run } from "../run.ts";
import type { Step } from "../system.ts";
import {
  type Dataset,
  makeParent,
  parentsToMake,
  readDatasets,
} from "./datasets.ts";
import type { Paths } from "./files.ts";
import { ask, must } from "./programs.ts";
import { MachineProblem } from "./types.ts";

type Vm = Machine["vms"][number];

const gib = 2 ** 30;
/** The size of a volume has to be a multiple of its blocks, and those have at most so many bytes. */
const largestBlock = 2 ** 20;
/** Never less than what somebody wants. */
const roundUp = (size: number) => Math.ceil(size / largestBlock) * largestBlock;
/** The smallest size in GB for machine.toml that a volume with so many bytes fits. */
const sizeToKeep = (now: number) => {
  const count = Math.floor(now / 1e9);
  const isEnough = roundUp(count * 1e9) >= now;
  return diskSizeText((isEnough ? count : count + 1) * 1e9);
};
/** A volume that a kill has left half written. Only these are ever deleted without a question. */
const unfinished = "snakeden:unfinished";
const hour = 60 * 60_000;

/** What has to happen with the disk of a VM before it can start. */
export type DiskWork =
  /** The volume that it comes from isn't touched, so the VM can go back to where it was. */
  | { kind: "clone"; from: string; to: string }
  /** `image` is what it begins with. Without one, it's empty. All sizes are in bytes, as machine.toml has them. */
  | { kind: "make"; to: string; size: number; image?: string }
  | { kind: "grow"; to: string; size: number };

export async function lookAtDisk(
  { name, disk, from, size, image, iso }: Vm,
  datasets: Dataset[],
  broken: ReadonlyMap<string, string>,
  run: Run,
  { mnt }: Pick<Paths, "mnt">,
): Promise<{ work?: DiskWork; problem?: string }> {
  if (iso) {
    const problem = broken.get(dirname(iso));
    if (problem) return { problem };
    if (!existsSync(join(mnt, iso.slice("/mnt".length)))) {
      return { problem: `The file ${iso} isn't there. Remove "iso".` };
    }
  }
  if (disk.startsWith("/")) {
    const problem = broken.get(dirname(disk));
    return problem ? { problem } : {};
  }
  const volume = datasets.find((dataset) => dataset.name === disk);
  if (volume?.isLocked) return { problem: `Its disk ${disk} is locked.` };
  if (volume) {
    if (!volume.isVolume) {
      return {
        problem: `${disk} is a dataset with files, and a VM needs a volume.`,
      };
    }
    if (!size) return {};
    const now = await sizeOf(disk, run);
    // One that somebody else has made can have the size to the byte.
    if (now === undefined || (now >= size && now <= roundUp(size))) return {};
    return now < size
      ? { work: { kind: "grow", to: disk, size } }
      : {
          problem: `Its disk has ${describeLeastSize(now)}, and a disk can't get smaller. Write "${sizeToKeep(now)}" or more in "size".`,
        };
  }
  const poolName = disk.split("/")[0]!;
  if (!datasets.some((dataset) => dataset.name === poolName)) {
    return { problem: `The pool ${poolName} isn't open.` };
  }
  if (!from) {
    return size
      ? { work: { kind: "make", to: disk, size, ...(image && { image }) } }
      : { problem: `Its disk ${disk} doesn't exist.` };
  }
  const command = ["zfs", "list", "-H", "-o", "name", "-t", "snapshot", from];
  return (await ask(run, command))
    ? { work: { kind: "clone", from, to: disk } }
    : {
        problem: `The snapshot ${from} for its disk doesn't exist. Take it with "zfs snapshot ${from}" after the old ${name} is shut down.`,
      };
}

export const describeWork = (work: DiskWork | undefined): string[] => {
  switch (work?.kind) {
    case "clone":
      return [`Its disk is made from ${work.from}.`];
    case "make": {
      const image = findImage(work.image);
      return [
        image
          ? `Its new disk has ${describeDiskSize(work.size)} and begins with ${image.name}.`
          : `Its new disk has ${describeDiskSize(work.size)} and is empty.`,
      ];
    }
    case "grow":
      return [`Its disk grows to ${describeDiskSize(work.size)}.`];
    default:
      return [];
  }
};

/** Where a volume is on this machine, which is somewhere else in a test. */
const placeOf = (volume: string, { dev }: Paths) => join(dev, "zvol", volume);

/** Answers whether it has made a disk that wasn't there. `getImage` is only for tests. */
export async function workOnDisk(
  work: DiskWork,
  { run, paths, prepared, getImage = download }: DiskTools,
  step: Step,
): Promise<boolean> {
  const { to } = work;
  if (work.kind === "grow") {
    const wanted = roundUp(work.size);
    const now = await sizeOf(to, run);
    if (now === undefined) {
      throw new MachineProblem(`Nobody knows how large the disk ${to} is.`);
    }
    // ZFS would cut off its end without a question.
    if (now >= wanted) return false;
    await must(
      run,
      ["zfs", "set", `volsize=${wanted}`, to],
      `Couldn't make the disk ${to} larger.`,
    );
    return false;
  }
  const isThere = async (name: string) =>
    (await readDatasets(run)).some((one) => one.name === name);
  if (await isThere(to)) {
    await waitFor(to, paths);
    return false;
  }
  const makeParents = async () => {
    for (const parent of parentsToMake(to, await readDatasets(run))) {
      await must(run, makeParent(parent), `Couldn't make the disk ${to}.`);
    }
  };
  if (work.kind === "clone") {
    await makeParents();
    await must(
      run,
      ["zfs", "clone", work.from, to],
      `Couldn't make the disk ${to}.`,
    );
    await waitFor(to, paths);
    return true;
  }

  const image = findImage(work.image);
  const file =
    image && (await (prepared?.get(image.id) ?? getImage(image, paths, step)));
  if (file) await checkSize(image, file, work.size, run);
  // Until everything is on it, it has another name, so that no VM ever starts from half of a system.
  const draft = `${to}-unfinished`;
  if (await isThere(draft)) {
    const mark = await ask(run, [
      ...["zfs", "get", "-H", "-o", "value", unfinished, draft],
    ]);
    if (mark?.trim() !== "yes") {
      throw new MachineProblem(
        `Something else is called ${draft}. Rename that.`,
      );
    }
    await must(run, ["zfs", "destroy", draft], `Couldn't delete ${draft}.`);
  }
  step(`Making a disk with ${describeDiskSize(work.size)}`);
  await makeParents();
  await must(
    run,
    [
      ...["zfs", "create", "-o", `${unfinished}=yes`],
      ...["-V", String(roundUp(work.size)), draft],
    ],
    `Couldn't make a disk with ${describeDiskSize(work.size)} on ${to.split("/")[0]}.`,
  );
  try {
    await waitFor(draft, paths);
    if (file) {
      step(`Writing ${image.name} to it`);
      await must(
        run,
        [
          ...["qemu-img", "convert", "-n", "-f", "qcow2", "-O", "raw"],
          ...[file, placeOf(draft, paths)],
        ],
        `Couldn't write ${image.name} to the disk.`,
        { timeoutMs: hour },
      );
    }
    await must(
      run,
      ["zfs", "rename", draft, to],
      `Couldn't name the disk ${to}.`,
    );
  } catch (error) {
    // It would only take space, and nobody would know what it is.
    await ask(run, ["zfs", "destroy", draft]);
    throw error;
  }
  // It's complete, so without this nothing is wrong either.
  await ask(run, ["zfs", "inherit", unfinished, to]);
  await waitFor(to, paths);
  return true;
}

/** Before anything is made. The list of images only knows what they needed when it was written. */
async function checkSize(
  { name }: VmImage,
  file: string,
  size: number,
  run: Run,
): Promise<void> {
  const command = ["qemu-img", "info", "--output=json", file];
  const sentence = `Couldn't read the image of ${name}.`;
  const answer = JSON.parse(await must(run, command, sentence)) as {
    "virtual-size"?: number;
  };
  const needed = answer["virtual-size"] ?? 0;
  if (needed <= roundUp(size)) return;
  throw new MachineProblem(
    `${name} needs a disk with at least ${wholeGigabytes(needed)} GB. Write "${diskSizeText(needed)}" or more in "size".`,
  );
}

export type DiskTools = {
  run: Run;
  paths: Paths;
  getImage?: (image: VmImage, paths: Paths, step: Step) => Promise<string>;
  /** The images that `prepareDisk` has got, by their ids. */
  prepared?: Map<string, Promise<string>>;
};

/** Gets what a new disk begins with, so that nothing has to wait for a slow download. */
export async function prepareDisk(
  work: DiskWork | undefined,
  { paths, prepared, getImage = download }: DiskTools,
  step: Step,
): Promise<void> {
  const image = work?.kind === "make" && findImage(work.image);
  if (!image || !prepared || prepared.has(image.id)) return;
  const getting = getImage(image, paths, step);
  prepared.set(image.id, getting);
  await getting.catch(() => {});
}

/** In bytes. */
export async function sizeOf(
  volume: string,
  run: Run,
): Promise<number | undefined> {
  const command = ["zfs", "get", "-H", "-p", "-o", "value", "volsize", volume];
  const size = Number((await ask(run, command))?.trim());
  return size > 0 ? size : undefined;
}

/** udev makes the link to it a moment later. */
async function waitFor(volume: string, paths: Paths): Promise<void> {
  const place = placeOf(volume, paths);
  for (let waited = 0; !existsSync(place); waited += 200) {
    if (waited > 30_000) {
      throw new MachineProblem(
        `The disk ${volume} was made, but doesn't appear.`,
      );
    }
    await sleep(200);
  }
}

/** The largest one has a bit less, and nobody should be able to fill the disk of the system. */
const largestImage = 3 * gib;

/**
 * Gets the newest image, unless it's here already. The checksum comes from the project itself over an
 * encrypted connection, also when somebody else holds the image for it.
 */
export async function download(
  image: VmImage,
  paths: Pick<Paths, "data">,
  step: Step,
  get: typeof fetch = fetch,
): Promise<string> {
  const { name, folder: from, hash } = image;
  const problem = (why: string) =>
    new MachineProblem(`Couldn't download ${name}. ${why}`);
  step(`Looking for the newest ${name}`);
  const silent = "Check the internet connection of the machine, and try again.";
  const read = async (path: string) => {
    const response = await get(from + path, {
      signal: AbortSignal.timeout(60_000),
    }).catch(() => undefined);
    if (!response?.ok) throw problem(silent);
    const text = await response.text();
    return text.slice(0, 1_000_000);
  };
  let list = image.sums;
  if (typeof list !== "string") {
    const found = list.exec(await read(""))?.[0];
    if (!found) throw problem("Its list of files looks different. Try later.");
    list = found;
  }
  const wanted = readSums(await read(list)).find(([file]) =>
    image.file.test(file),
  );
  if (!wanted) throw problem("Its list of files looks different. Try later.");
  const [file, sum] = wanted;

  const folder = join(paths.data, "images");
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const kept = `${image.id}-${sum.slice(0, 32)}.qcow2`;
  const path = join(folder, kept);
  // Older ones of the same system, and what a kill has left.
  for (const one of readdirSync(folder)) {
    if (one.startsWith(`${image.id}-`) && one !== kept) {
      rmSync(join(folder, one), { force: true });
    }
  }
  if (existsSync(path)) return path;

  step(`Downloading ${name}`);
  const response = await get(from + file, {
    signal: AbortSignal.timeout(2 * hour),
  }).catch(() => undefined);
  if (!response?.ok || !response.body) throw problem(silent);
  const size = Number(response.headers.get("content-length") ?? 0);
  const { bavail, bsize } = statfsSync(folder);
  if (size + 2 * gib > bavail * bsize) {
    throw problem(
      `The disk of the system needs ${Math.ceil((size + 2 * gib) / 1e9)} GB of free space for that.`,
    );
  }
  const draft = `${path}.part`;
  const target = createWriteStream(draft, { mode: 0o600 });
  const digest = createHash(hash);
  let bytes = 0;
  let told = 0;
  try {
    for await (const part of response.body) {
      bytes += part.byteLength;
      if (bytes > largestImage)
        throw problem("The file is larger than it should be.");
      digest.update(part);
      if (!target.write(part)) {
        await new Promise((resolve) => target.once("drain", resolve));
      }
      const percent = size > 0 ? Math.floor((bytes / size) * 10) * 10 : 0;
      if (percent > told && percent < 100) {
        told = percent;
        step(`Downloading ${name}, ${percent} %`);
      }
    }
    target.end();
    await finished(target);
    if (digest.digest("hex") !== sum) {
      throw problem("The file has another checksum than it should.");
    }
    renameSync(draft, path);
    return path;
  } catch (error) {
    target.destroy();
    rmSync(draft, { force: true });
    if (error instanceof MachineProblem) throw error;
    console.error(`Couldn't download ${from}${file}:`, error);
    throw problem(silent);
  }
}

/** Both spellings: "<sum>  <file>" and "SHA256 (<file>) = <sum>". */
export function readSums(text: string): [file: string, sum: string][] {
  return text.split("\n").flatMap((line): [string, string][] => {
    const [, sum, file] = /^([0-9a-f]{64,128})\s+\*?(\S+)$/i.exec(line) ?? [];
    if (sum && file) return [[file, sum.toLowerCase()]];
    const [, other, its] =
      /^SHA\d+ \((\S+)\) = ([0-9a-f]{64,128})$/i.exec(line) ?? [];
    return other && its ? [[other, its.toLowerCase()]] : [];
  });
}
