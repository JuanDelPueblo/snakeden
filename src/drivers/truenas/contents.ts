import type { Pool } from "../../core/types.ts";

type Size = { parsed: number | null };

/** A node of `pool.dataset.query` with `flat: false` (plugins/pool_/dataset_query_utils.py). */
export type Dataset = {
  /** The full path, for example "fast/apps/jellyfin". */
  id: string;
  type: string;
  used: Size;
  available: Size;
  usedbydataset: Size;
  usedbychildren: Size;
  usedbysnapshots: Size;
  usedbyrefreservation: Size;
  reservation: Size;
  children: Dataset[];
};

/** The properties to ask for, so that TrueNAS doesn't read the 25 others of each dataset. */
export const datasetProperties = [
  "used",
  "available",
  "usedbydataset",
  "usedbychildren",
  "usedbysnapshots",
  "usedbyrefreservation",
  "reservation",
];

/** What other parts of TrueNAS know about datasets. */
export type Meanings = {
  /** The name of the virtual machine that uses a volume, by the path of the volume. */
  vmDisks: Map<string, string>;
  /** Where replication tasks put their copies, and whether the originals are on the same machine. */
  copies: Map<string, "local" | "remote">;
};

/** Common names for the folder that holds one folder per app. */
const appFolders =
  /^(apps?|app-?data|docker|compose|containers?|services|stacks?)$/i;

/** What the name of a dataset ends with that shows an older copy of an app's data for a while. */
export const undoSuffix = "-snakeden-undo";

const labels: [RegExp, string][] = [
  [/^(home|homes|home-?dirs?|users)$/i, "Home folders"],
  [/^backups?$/i, "Backups"],
  [/^media$/i, "Media"],
];
const plainNames =
  /^(movies|films|series|shows|tv|music|photos|pictures|videos|downloads|documents|files|shares?)$/i;

const otherFiles = "Other files";
/** Every empty dataset takes some hundred kilobytes, which is not worth a line. */
const minimumBytes = 1024 ** 2;

type Entry = Pool["contents"][number];

/** The numbers that the TrueNAS storage page shows: space for files, after what the layout costs. */
export function poolUsage(root: Dataset): Pool["usage"] {
  const usedBytes = root.used.parsed ?? 0;
  return { usedBytes, totalBytes: usedBytes + (root.available.parsed ?? 0) };
}

/**
 * Turns the dataset tree of a pool into a short list. Each byte lands in exactly one entry, because
 * ZFS splits what a dataset uses into itself, its snapshots, its reservation and its children, and the
 * entries are made only from those parts.
 */
export function poolContents(
  root: Dataset,
  machineId: string,
  meanings: Meanings,
): Entry[] {
  const entries = new Map<string, Entry>();
  function add(label: string, bytes: number, appId?: string) {
    const key = appId ?? label;
    const entry = entries.get(key);
    if (entry) entry.bytes += bytes;
    else entries.set(key, { label, bytes, ...(appId && { appId }) });
  }

  /** `inside` is the entry that takes the dataset's own files. Unset, the dataset may choose. */
  function visit(
    dataset: Dataset,
    inside: { label: string; appId?: string } | null,
  ) {
    const copy = meanings.copies.get(dataset.id);
    if (copy) {
      const label =
        copy === "local" ? "Local copies" : "Copies from another machine";
      return add(label, dataset.used.parsed ?? 0);
    }
    const old = dataset.usedbysnapshots.parsed ?? 0;
    add("Old versions (snapshots)", old);
    if (dataset.type === "VOLUME") {
      const vm = meanings.vmDisks.get(dataset.id);
      const label = vm ? `${vm} (VM)` : "Other VM disks";
      return add(label, (dataset.used.parsed ?? 0) - old);
    }

    const name = lastPart(dataset.id);
    const holdsApps = !inside && isAppFolder(dataset);
    const own = inside ?? (holdsApps ? { label: "Other app data" } : choose());
    function choose() {
      const passThrough =
        dataset === root || dataset.children.some(leadsToKnown);
      return passThrough && !knownLabel(name)
        ? null
        : { label: knownLabel(name) ?? readable(name) };
    }
    add(
      own?.label ?? otherFiles,
      (dataset.usedbydataset.parsed ?? 0) +
        (dataset.usedbyrefreservation.parsed ?? 0),
      own?.appId,
    );

    let children = 0;
    for (const child of dataset.children) {
      const used = child.used.parsed ?? 0;
      const reserved = Math.max(0, (child.reservation.parsed ?? 0) - used);
      children += used + reserved;
      add("Reserved space", reserved);
      // An opened copy takes only what differs from the original, and it belongs to the same app.
      const app = appName(child.id);
      visit(
        child,
        holdsApps && child.type !== "VOLUME"
          ? { label: app, appId: `${machineId}/${app}` }
          : own,
      );
    }
    // TrueNAS leaves out its own datasets, such as the one with all app images.
    const hidden = (dataset.usedbychildren.parsed ?? 0) - children;
    add("App images and system files", Math.max(0, hidden));
  }

  visit(root, null);
  const list = [...entries.values()]
    .filter((entry) => entry.bytes >= minimumBytes || entry.appId)
    .sort((a, b) => b.bytes - a.bytes);

  // TrueNAS reads the numbers one after the other, so they can disagree a little during writes.
  let excess =
    list.reduce((sum, entry) => sum + entry.bytes, 0) - (root.used.parsed ?? 0);
  for (const entry of list) {
    if (excess <= 0) break;
    const cut = Math.min(excess, entry.bytes);
    entry.bytes -= cut;
    excess -= cut;
  }
  return list;
}

function isAppFolder(dataset: Dataset): boolean {
  return (
    appFolders.test(lastPart(dataset.id)) &&
    dataset.children.some((child) => child.type !== "VOLUME")
  );
}

/**
 * The datasets that hold one folder per app by the same rules, also those without an app yet. What
 * is inside of one, of a copy or of something else that is known isn't one.
 */
export function appFoldersIn<
  Entry extends { id: string; type: string; children: Entry[] },
>(tree: Entry[], copies: Meanings["copies"]): Entry[] {
  return tree.flatMap((dataset) => {
    const name = lastPart(dataset.id);
    if (dataset.type === "VOLUME" || copies.has(dataset.id)) return [];
    if (appFolders.test(name)) return [dataset];
    return knownLabel(name) ? [] : appFoldersIn(dataset.children, copies);
  });
}

/** Whether this dataset or one below it means something, so that its parents are only a wrapper. */
function leadsToKnown(dataset: Dataset): boolean {
  if (dataset.type === "VOLUME") return false;
  return (
    isAppFolder(dataset) ||
    knownLabel(lastPart(dataset.id)) !== undefined ||
    dataset.children.some(leadsToKnown)
  );
}

function knownLabel(name: string): string | undefined {
  const label = labels.find(([pattern]) => pattern.test(name))?.[1];
  return label ?? (plainNames.test(name) ? readable(name) : undefined);
}

export function lastPart(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

/** The name of the app that a dataset in an app folder belongs to. */
export function appName(id: string): string {
  const name = lastPart(id);
  return name.endsWith(undoSuffix) ? name.slice(0, -undoSuffix.length) : name;
}

/** "family-photos" becomes "Family photos". */
function readable(name: string): string {
  const words = name.replace(/[-_]+/g, " ").trim() || name;
  return words.charAt(0).toUpperCase() + words.slice(1);
}
