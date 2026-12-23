import type { PoolReport } from "./protocol.ts";

/** One of ZFS, with the size of its parts in bytes. */
export type Dataset = {
  /** The full path, for example "fast/apps/jellyfin". */
  id: string;
  type: string;
  used: number;
  available: number;
  usedbydataset: number;
  usedbychildren: number;
  usedbysnapshots: number;
  usedbyrefreservation: number;
  reservation: number;
  children: Dataset[];
};

/** The properties to ask for. Each dataset has many others. */
export const datasetProperties = [
  "used",
  "available",
  "usedbydataset",
  "usedbychildren",
  "usedbysnapshots",
  "usedbyrefreservation",
  "reservation",
];

/** Common names for the folder that holds one folder per app. */
const appFolders =
  /^(apps?|app-?data|docker|compose|containers?|services|stacks?)$/i;

const labels: [RegExp, string][] = [
  [/^(home|homes|home-?dirs?|users)$/i, "Home folders"],
  [/^backups?$/i, "Backups"],
  [/^media$/i, "Media"],
];
const plainNames =
  /^(movies|films|series|shows|tv|music|photos|pictures|videos|downloads|documents|files|shares?)$/i;

/** Every empty dataset takes some hundred kilobytes, which is not worth a line. */
const minimumBytes = 1024 ** 2;

type Entry = PoolReport["contents"][number];

/** Space for files, after what the layout costs. */
export function poolUsage(root: Dataset): PoolReport["usage"] {
  const usedBytes = root.used;
  return { usedBytes, totalBytes: usedBytes + root.available };
}

/**
 * Turns the dataset tree of a pool into a short list. Each byte lands in exactly one entry, because
 * ZFS splits what a dataset uses into itself, its snapshots, its reservation and its children, and the
 * entries are made only from those parts.
 */
export function poolContents(root: Dataset): Entry[] {
  type Owner = Omit<Entry, "bytes">;
  const entries = new Map<string, Entry>();
  function add(owner: Owner, bytes: number) {
    const { label, kind, app, volume, folder } = owner;
    // An app, a disk or a folder can be called like one of the other entries.
    const key = app
      ? `app ${app}`
      : volume
        ? `volume ${volume}`
        : `${kind ?? ""} ${label}`;
    const entry = entries.get(key);
    if (!entry) return void entries.set(key, { ...owner, bytes });
    entry.bytes += bytes;
    // Several folders have the same name, so this is none of them.
    if (entry.folder !== folder) delete entry.folder;
  }

  /** `inside` is the entry that takes the dataset's own files. Unset, the dataset may choose. */
  function visit(dataset: Dataset, inside: Owner | null) {
    const old = dataset.usedbysnapshots;
    add({ label: "Snapshots", kind: "snapshots" }, old);
    if (dataset.type === "VOLUME") {
      const volume = dataset.id;
      return add(
        { label: `Disk of ${lastPart(volume)}`, kind: "vms", volume },
        dataset.used - old,
      );
    }

    const name = lastPart(dataset.id);
    const holdsApps = !inside && isAppFolder(dataset);
    const own =
      inside ??
      (holdsApps
        ? { label: "Other app data", kind: "apps" as const }
        : choose());
    function choose() {
      const passThrough =
        dataset === root || dataset.children.some(leadsToKnown);
      return passThrough && !knownLabel(name)
        ? null
        : {
            label: knownLabel(name) ?? readable(name),
            ...(dataset !== root && { folder: dataset.id }),
          };
    }
    add(
      own ?? { label: "Other files" },
      dataset.usedbydataset + dataset.usedbyrefreservation,
    );

    let children = 0;
    for (const child of dataset.children) {
      const used = child.used;
      const reserved = Math.max(0, child.reservation - used);
      children += used + reserved;
      add({ label: "Reserved space", kind: "reserved" }, reserved);
      visit(
        child,
        holdsApps && child.type !== "VOLUME"
          ? {
              ...{ label: lastPart(child.id), kind: "apps" },
              app: lastPart(child.id),
            }
          : own,
      );
    }
    // Those that belong to the system aren't in the tree, such as the one with all app images.
    const hidden = dataset.usedbychildren - children;
    add(
      { label: "App images and system files", kind: "system" },
      Math.max(0, hidden),
    );
  }

  visit(root, null);
  const list = [...entries.values()]
    .filter((entry) => entry.bytes >= minimumBytes || entry.app)
    .sort((a, b) => b.bytes - a.bytes);

  // ZFS reads the numbers one after the other, so they can disagree a little during writes.
  let excess = list.reduce((sum, entry) => sum + entry.bytes, 0) - root.used;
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

function lastPart(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

/** "family-photos" becomes "Family photos". */
function readable(name: string): string {
  const words = name.replace(/[-_]+/g, " ").trim() || name;
  return words.charAt(0).toUpperCase() + words.slice(1);
}
