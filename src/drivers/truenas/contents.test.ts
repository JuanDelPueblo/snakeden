import { expect, test } from "bun:test";
import { type Dataset, poolContents, poolUsage } from "../../zfs/contents.ts";
import { dataset } from "./fake-truenas.ts";

const mb = 1024 ** 2;
const none = { vmDisks: new Map(), copies: new Map() };

function contents(root: Dataset, meanings: Partial<typeof none> = {}) {
  const list = poolContents(root, "home-server", { ...none, ...meanings });
  const sum = list.reduce((total, entry) => total + entry.bytes, 0);
  expect(sum).toBeLessThanOrEqual(root.used.parsed ?? 0);
  return Object.fromEntries(
    list.map((entry) => [entry.appId ?? entry.label, entry.bytes / mb]),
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
    dataset("fast/debian-disk", {
      own: 30 * mb,
      reserved: 70 * mb,
      type: "VOLUME",
    }),
    dataset("fast/unused-disk", { own: 3 * mb, type: "VOLUME" }),
    dataset("fast/copies", { own: 0 }, [
      dataset("fast/copies/apps", { own: 200 * mb, snapshots: 60 * mb }),
    ]),
  ]);
  const list = contents(root, {
    vmDisks: new Map([["fast/debian-disk", "debian"]]),
    copies: new Map([["fast/copies/apps", "local"]]),
  });
  expect(list).toEqual({
    Media: 1500,
    "home-server/immich": 300,
    "Local copies": 260,
    "home-server/jellyfin": 120,
    "debian (VM)": 100,
    "Home folders": 50,
    "App images and system files": 40,
    "Old versions (snapshots)": 17,
    "Other files": 5,
    "Other VM disks": 3,
    "Other app data": 2,
  });
  const total = Object.values(list).reduce((sum, value) => sum + value, 0);
  expect(total * mb).toBe(root.used.parsed ?? 0);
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
    "home-server/forgejo": 9,
    "Old stuff": 4,
  });
});

test("an older copy that is open belongs to its app and isn't one of its own", () => {
  const root = dataset("tank", {}, [
    dataset("tank/apps", {}, [
      dataset("tank/apps/forgejo", { own: 9 * mb }),
      dataset("tank/apps/forgejo-snakeden-undo", { own: 2 * mb }),
    ]),
  ]);
  expect(contents(root)).toEqual({ "home-server/forgejo": 11 });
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
});

test("numbers that disagree during writes never add up to more than what is used", () => {
  const root = dataset("tank", {}, [
    dataset("tank/media", { own: 100 * mb }),
    dataset("tank/homes", { own: 50 * mb }),
  ]);
  root.used.parsed = 140 * mb;
  expect(contents(root)).toEqual({ Media: 90, "Home folders": 50 });
});
