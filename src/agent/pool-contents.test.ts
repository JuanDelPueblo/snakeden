import { expect, test } from "bun:test";
import { type Dataset, poolContents, poolUsage } from "./pool-contents.ts";

const mb = 1024 ** 2;
/** Builds the numbers the way ZFS does: `used` is the sum of its four parts. */
function dataset(
  id: string,
  {
    own = 0,
    snapshots = 0,
    reserved = 0,
    hidden = 0,
    reservation = 0,
    available = 0,
    type = "FILESYSTEM",
  } = {},
  children: Dataset[] = [],
): Dataset {
  const below = children.reduce(
    (sum, child) => sum + Math.max(child.used, child.reservation),
    hidden,
  );
  return {
    id,
    type,
    used: own + snapshots + reserved + below,
    available: available,
    usedbydataset: own,
    usedbysnapshots: snapshots,
    usedbyrefreservation: reserved,
    usedbychildren: below,
    reservation: reservation,
    children,
  };
}

function contents(root: Dataset) {
  const list = poolContents(root);
  const sum = list.reduce((total, entry) => total + entry.bytes, 0);
  expect(sum).toBeLessThanOrEqual(root.used);
  return Object.fromEntries(
    list.map(({ label, bytes }) => [label, bytes / mb]),
  );
}

test("usage counts the space for files, not the raw disks", () => {
  expect(poolUsage(dataset("fast", { own: 300, available: 700 }))).toEqual({
    usedBytes: 300,
    totalBytes: 1000,
  });
});

test("a typical pool becomes a short list in which every byte counts once", () => {
  const root = dataset("fast", { own: 5 * mb, hidden: 40 * mb }, [
    dataset("fast/apps", { own: 2 * mb }, [
      dataset("fast/apps/jellyfin", { own: 100 * mb, snapshots: 10 * mb }, [
        dataset("fast/apps/jellyfin/cache", { own: 20 * mb }),
      ]),
      dataset("fast/apps/immich", { own: 300 * mb }),
    ]),
    dataset("fast/media", { own: 1000 * mb }, [
      dataset("fast/media/movies", { own: 500 * mb }),
    ]),
    dataset("fast/homes", { snapshots: 7 * mb }, [
      dataset("fast/homes/alex", { own: 50 * mb }),
    ]),
    dataset("fast/windows-disk", {
      own: 30 * mb,
      reserved: 70 * mb,
      type: "VOLUME",
    }),
    dataset("fast/unused-disk", { own: 3 * mb, type: "VOLUME" }),
  ]);
  const kinds = poolContents(root).flatMap(({ label, kind }) =>
    kind ? [[label, kind]] : [],
  );
  expect(kinds).toEqual([
    ["immich", "apps"],
    ["jellyfin", "apps"],
    ["Disk of windows-disk", "vms"],
    ["App images and system files", "system"],
    ["Snapshots", "snapshots"],
    ["Other app data", "apps"],
    ["Disk of unused-disk", "vms"],
  ]);
  const list = contents(root);
  expect(list).toEqual({
    Media: 1500,
    immich: 300,
    jellyfin: 120,
    "Disk of windows-disk": 100,
    "Disk of unused-disk": 3,
    "Home folders": 50,
    "App images and system files": 40,
    Snapshots: 17,
    "Other files": 5,
    "Other app data": 2,
  });
  const total = Object.values(list).reduce((sum, value) => sum + value, 0);
  expect(total * mb).toBe(root.used);
});

test("app data is found below a wrapper, whatever the wrapper is called", () => {
  const root = dataset("tank", {}, [
    dataset("tank/everything", {}, [
      dataset("tank/everything/appdata", {}, [
        dataset("tank/everything/appdata/forgejo", { own: 9 * mb }),
      ]),
      dataset("tank/everything/old_stuff", { own: 4 * mb }),
    ]),
  ]);
  expect(contents(root)).toEqual({
    forgejo: 9,
    "Old stuff": 4,
  });
});

test("a folder that nobody knows keeps its name and holds all below it", () => {
  const root = dataset("tank", {}, [
    dataset("tank/family-archive", { own: mb }, [
      dataset("tank/family-archive/2020", { own: 2 * mb }),
    ]),
  ]);
  expect(contents(root)).toEqual({ "Family archive": 3 });
});

test("space set aside for a folder is not called system files", () => {
  const root = dataset("tank", {}, [
    dataset("tank/media", { own: 10 * mb, reservation: 100 * mb }),
  ]);
  expect(contents(root)).toEqual({ "Reserved space": 90, Media: 10 });
  expect(poolContents(root)[0]!.kind).toBe("reserved");
});

test("numbers that disagree during writes never add up to more than what is used", () => {
  const root = dataset("tank", {}, [
    dataset("tank/media", { own: 100 * mb }),
    dataset("tank/homes", { own: 50 * mb }),
  ]);
  root.used = 140 * mb;
  expect(contents(root)).toEqual({ Media: 90, "Home folders": 50 });
});

test("an app isn't mixed up with an entry of the same name", () => {
  const root = dataset("tank", {}, [
    dataset("tank/apps", {}, [dataset("tank/apps/Media", { own: 2 * mb })]),
    dataset("tank/media", { own: 5 * mb }),
  ]);
  expect(poolContents(root)).toEqual([
    { label: "Media", bytes: 5 * mb, folder: "tank/media" },
    { label: "Media", bytes: 2 * mb, kind: "apps", app: "Media" },
  ]);
});

test("a disk of a VM, an app and a folder say which one they are", () => {
  const root = dataset("tank", {}, [
    dataset("tank/vms", {}, [
      dataset("tank/vms/dev", { own: 30 * mb, type: "VOLUME" }),
    ]),
    dataset("tank/apps", {}, [dataset("tank/apps/wiki", { own: 20 * mb })]),
    dataset("tank/photos", { own: 10 * mb }),
    // Two with one name are together, and lead nowhere.
    dataset("tank/a", {}, [dataset("tank/a/music", { own: 3 * mb })]),
    dataset("tank/b", {}, [dataset("tank/b/music", { own: 2 * mb })]),
  ]);
  expect(poolContents(root)).toEqual([
    {
      ...{ label: "Disk of dev", kind: "vms", volume: "tank/vms/dev" },
      bytes: 30 * mb,
    },
    { label: "wiki", bytes: 20 * mb, kind: "apps", app: "wiki" },
    { label: "Photos", bytes: 10 * mb, folder: "tank/photos" },
    { label: "Music", bytes: 5 * mb },
  ]);
});

test("a folder called snapshots doesn't count as snapshots", () => {
  const root = dataset("tank", {}, [
    dataset("tank/snapshots", { own: 900 * mb }),
    dataset("tank/photos", { own: 10 * mb, snapshots: 2 * mb }),
  ]);
  expect(poolContents(root)).toEqual([
    { label: "Snapshots", bytes: 900 * mb, folder: "tank/snapshots" },
    { label: "Photos", bytes: 10 * mb, folder: "tank/photos" },
    { label: "Snapshots", bytes: 2 * mb, kind: "snapshots" },
  ]);
});
