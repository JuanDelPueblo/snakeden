import { makeParent, parentsToMake } from "../machine/datasets.ts";
import type { Run } from "../run.ts";

/** Everything that the backups ask of ZFS. Nothing else here starts one of its programs. */
export class Zfs {
  private readonly run: Run;

  constructor(run: Run) {
    this.run = run;
  }

  /** The datasets that are mounted, also with a mount point that ZFS doesn't know. */
  async mounted(): Promise<{ dataset: string; folder: string }[]> {
    const { code, out } = await this.run([
      ...["findmnt", "--json", "--list", "--types", "zfs"],
      ...["--output", "SOURCE,TARGET"],
    ]);
    // It ends with 1 when there are none.
    if (code !== 0 || !out.trim()) return [];
    const { filesystems = [] } = JSON.parse(out) as {
      filesystems?: { source: string; target: string }[];
    };
    return filesystems
      .filter(({ source }) => !source.includes("@"))
      .map(({ source, target }) => ({ dataset: source, folder: target }));
  }

  /** The ones that should be mounted but aren't, for example because they are locked. */
  async unmounted(): Promise<{ dataset: string; folder: string }[]> {
    const out = await this.must([
      ...["zfs", "list", "-H", "-t", "filesystem"],
      ...["-o", "name,mountpoint,mounted,canmount"],
    ]);
    return out.split("\n").flatMap((line) => {
      const [dataset = "", folder = "", mounted, can] = line.split("\t");
      const isMissing =
        folder.startsWith("/") && mounted === "no" && can === "on";
      return isMissing ? [{ dataset, folder }] : [];
    });
  }

  /** With all datasets below it, at the same moment. */
  async snapshot(dataset: string, name: string, isDeep = false) {
    const deep = isDeep ? ["-r"] : [];
    await this.must(["zfs", "snapshot", ...deep, `${dataset}@${name}`]);
  }

  async destroySnapshot(dataset: string, name: string, isDeep = false) {
    // A mistake here must never be able to destroy a whole dataset.
    if (!name || /[@#/,%]/.test(name)) throw new Error("Not a snapshot.");
    const deep = isDeep ? ["-r"] : [];
    await this.must(["zfs", "destroy", ...deep, `${dataset}@${name}`]);
  }

  async bookmark(dataset: string, name: string): Promise<void> {
    await this.must([
      ...["zfs", "bookmark"],
      ...[`${dataset}@${name}`, `${dataset}#${name}`],
    ]);
  }

  async destroyBookmark(dataset: string, name: string): Promise<void> {
    if (!name || /[@#/,%]/.test(name)) throw new Error("Not a bookmark.");
    await this.must(["zfs", "destroy", `${dataset}#${name}`]);
  }

  /** The full names of all snapshots with this name. */
  async findSnapshots(name: string): Promise<string[]> {
    const { code, out } = await this.run(
      ["zfs", "list", "-H", "-o", "name", "-t", "snapshot"],
      { timeoutMs: 10 * 60_000 },
    );
    if (code !== 0) return [];
    return out.split("\n").filter((line) => line.endsWith(`@${name}`));
  }

  /** The snapshots and bookmarks of one dataset, oldest first. Undefined when it isn't there. */
  async marksOf(dataset: string): Promise<Mark[] | undefined> {
    if ((await this.property(dataset, "type")) === undefined) return undefined;
    const out = await this.must([
      ...["zfs", "list", "-H", "-p", "-d", "1", "-s", "createtxg"],
      ...["-t", "snapshot,bookmark", "-o", "name,guid", dataset],
    ]);
    return out.split("\n").flatMap((line) => {
      const [full = "", guid = ""] = line.split("\t");
      const [, sign, name = ""] = /^[^@#]+([@#])(.+)$/.exec(full) ?? [];
      return sign ? [{ name, guid, isBookmark: sign === "#" }] : [];
    });
  }

  /** Undefined when the dataset isn't there or doesn't have it. */
  async property(dataset: string, name: string): Promise<string | undefined> {
    const { code, out, error } = await this.run([
      ...["zfs", "get", "-H", "-p", "-o", "value", name, dataset],
    ]);
    if (code !== 0) {
      if (/does not exist/i.test(error)) return undefined;
      throw new ZfsError(`zfs get ended with ${code}: ${error}`);
    }
    const value = out.trim();
    return value === "-" || value === "" ? undefined : value;
  }

  /** A received volume appears in ZFS before udev creates the device that Incus opens. */
  async waitForDevice(volume: string): Promise<boolean> {
    for (let attempt = 0; attempt <= 150; attempt++) {
      const { code } = await this.run(["test", "-b", `/dev/zvol/${volume}`], {
        timeoutMs: 5000,
      });
      if (code === 0) return true;
      if (attempt < 150) await Bun.sleep(200);
    }
    return false;
  }

  async createParents(dataset: string): Promise<void> {
    const names = await this.must(["zfs", "list", "-H", "-o", "name"]);
    const known = names.split("\n").map((name) => ({ name }));
    // The last part is one that only holds others too.
    for (const name of parentsToMake(`${dataset}/copy`, known)) {
      await this.must(makeParent(name));
    }
  }

  /**
   * Copies a snapshot to another pool, or only what is new since a mark that both sides have. It never
   * changes what is there already, and what is interrupted leaves nothing.
   */
  async send(
    options: {
      dataset: string;
      snapshot: string;
      since?: Mark;
      to: string;
      /** For a new copy only. */
      properties?: Record<string, string>;
    },
    signal?: AbortSignal,
  ): Promise<void> {
    const { dataset, snapshot, since, to, properties = {} } = options;
    const from = since
      ? ["-i", `${dataset}${since.isBookmark ? "#" : "@"}${since.name}`]
      : [];
    await this.pipe(
      // Large blocks and compressed data go over as they are.
      ["zfs", "send", "-L", "-c", "-e", ...from, `${dataset}@${snapshot}`],
      [
        ...["zfs", "receive", "-u"],
        ...Object.entries(properties).flatMap(([name, value]) => [
          "-o",
          `${name}=${value}`,
        ]),
        to,
      ],
      signal,
    );
  }

  private async pipe(from: string[], to: string[], signal?: AbortSignal) {
    const line = [from, to].map((one) => one.map(quote).join(" ")).join(" | ");
    await this.must(
      ["nice", "-n", "19", "bash", "-o", "pipefail", "-c", line],
      { timeoutMs: 20 * 24 * 3_600_000, ...(signal && { signal }) },
    );
  }

  private async must(
    command: string[],
    options: Parameters<Run>[1] = { timeoutMs: 10 * 60_000 },
  ): Promise<string> {
    const { code, out, error } = await this.run(command, options);
    if (code === 0) return out;
    throw new ZfsError(error.trim() || `ZFS ended with ${code}.`);
  }
}

export type Mark = { name: string; guid: string; isBookmark: boolean };

/** The message is what ZFS says. */
export class ZfsError extends Error {
  override name = "ZfsError";
}

const quote = (word: string) => `'${word.replaceAll("'", "'\\''")}'`;
