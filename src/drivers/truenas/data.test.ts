import { afterEach, expect, test } from "bun:test";
import type { AppData, DriverUpdate } from "../../core/drivers.ts";
import { openTestDatabase } from "../../core/test-database.ts";
import { makeCertificate } from "./fake-certificates.ts";
import type { Extras, FakeDataset } from "./fake-data.ts";
import {
  dataset,
  FakeError,
  type FakeTrueNas,
  pool,
  startFakeTrueNas,
} from "./fake-truenas.ts";
import { trueNasDriver } from "./index.ts";

const certificate = makeCertificate();
const mark = "0196-mark";
const before = "snakeden-20260530-1000";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

/** What the den makes for an app. */
const ours = (id: string, changes: Extras = {}): Extras => ({
  guid: "7000000000000000123",
  properties: { "snakeden:dataset": id, "snakeden:mark": mark },
  ...changes,
});
const jellyfin: AppData = {
  id: "fast/apps/jellyfin",
  path: "/mnt/fast/apps/jellyfin",
  stamp: "7000000000000000123",
};

/** A pool with an app folder in which jellyfin is ours. */
async function start(
  apps: FakeDataset[] = [
    dataset(jellyfin.id, {
      own: 300,
      available: 700,
      extras: ours(jellyfin.id),
    }),
  ],
  prepare: (server: FakeTrueNas) => void = () => {},
) {
  const server = startFakeTrueNas(certificate);
  cleanups.push(server.stop);
  prepare(server);
  server.state.datasets = [
    dataset("fast", { available: 700 }, [
      dataset("fast/apps", { available: 700 }, apps),
    ]),
  ];
  const driver = trueNasDriver(
    {
      machine: { id: "home-server", name: "Home server" },
      url: server.url,
      key: "1-correct-key",
      certificateSha256: certificate.sha256,
      database: openTestDatabase(),
    },
    {
      refreshEveryMs: 60_000,
      retryMs: 20,
      longestRetryMs: 50,
      refusedRetryMs: 60_000,
      settleMs: 10,
      lookEveryMs: 20,
      reconnectMs: 1000,
      startMs: 200,
      stopMarginMs: 100,
      answerMs: 100,
    },
  );
  const seen: DriverUpdate = {};
  const stop = new AbortController();
  void driver.run((update) => void Object.assign(seen, update), stop.signal);
  cleanups.push(() => stop.abort());
  const deadline = Date.now() + 3000;
  while (seen.connection?.state !== "connected") {
    if (Date.now() > deadline) throw new Error("It never connected.");
    await Bun.sleep(5);
  }
  return { server, driver, state: server.state };
}

function find(
  server: FakeTrueNas,
  id: string,
  among = server.state.datasets,
): FakeDataset | undefined {
  for (const entry of among) {
    const found = entry.id === id ? entry : find(server, id, entry.children);
    if (found) return found;
  }
  return undefined;
}

/** Every request that changes something, without its parameters. */
const changes = (server: FakeTrueNas) =>
  server.calls
    .map(({ method }) => method)
    .filter((method) => /\.(create|delete|clone|update)$/.test(method));

/** The request arrives and is carried out, but its answer never comes. */
function loseAnswer(server: FakeTrueNas, method: string, carriedOut = true) {
  const working = server.methods[method] as (...params: unknown[]) => unknown;
  server.methods[method] = (...params: unknown[]) => {
    server.methods[method] = working as never;
    if (carriedOut) working(...params);
    server.dropConnections();
    return new Promise(() => {});
  };
}

test("new app data goes to the folder where most apps are", async () => {
  const { driver, state } = await start();
  state.datasets.push(
    dataset("tank", { available: 9000 }, [
      dataset("tank/docker", { available: 9000 }),
      dataset("tank/copies", {}, [dataset("tank/copies/apps")]),
      dataset("tank/old", { extras: { properties: { readonly: "on" } } }, [
        dataset("tank/old/apps"),
      ]),
      dataset("tank/safe", { extras: { locked: true } }, [
        dataset("tank/safe/apps", { extras: { locked: true } }),
      ]),
    ]),
  );
  state.replications = [
    {
      transport: "LOCAL",
      direction: "PUSH",
      target_dataset: "tank/copies/apps",
    },
  ];
  expect(await driver.dataPlaces()).toEqual([
    { id: "fast/apps", path: "/mnt/fast/apps", freeBytes: 700 },
    { id: "tank/docker", path: "/mnt/tank/docker", freeBytes: 9000 },
  ]);
});

test("a machine without app data gets a folder for it with the first app", async () => {
  const { driver, server, state } = await start();
  state.datasets = [
    dataset("fast", { available: 700 }),
    dataset("tank", { available: 900 }),
    dataset("ill", { available: 9000 }),
  ];
  state.pools = [
    pool("fast", []),
    pool("tank", []),
    pool("ill", [], { healthy: false }),
  ];
  // Someone keeps files there, and TrueNAS can't put a dataset over them.
  state.folders = ["/mnt/tank/apps"];
  expect(await driver.dataPlaces()).toEqual([
    { id: "fast/apps", path: "/mnt/fast/apps", freeBytes: 700 },
  ]);
  const made = await driver.makeData("fast/apps", "jellyfin", mark);
  expect(made).toEqual({
    id: "fast/apps/jellyfin",
    path: "/mnt/fast/apps/jellyfin",
    stamp: find(server, "fast/apps/jellyfin")!.extras!.guid!,
  });
  // A second try finds everything.
  expect(await driver.makeData("fast/apps", "jellyfin", mark)).toEqual(made);
  expect(changes(server)).toHaveLength(2);
});

test("making data never takes over what is there already", async () => {
  const { driver, server, state } = await start([
    dataset("fast/apps/foreign"),
    dataset("fast/apps/other", { extras: ours("fast/apps/other") }),
    // Inherits every mark of its parent in TrueNAS, but none is its own.
    dataset("fast/apps/renamed", { extras: ours("fast/apps/before") }),
  ]);
  state.folders = ["/mnt/fast/apps/plain"];
  for (const name of ["foreign", "renamed", "plain"]) {
    await expect(driver.makeData("fast/apps", name, mark)).rejects.toThrow(
      `already has something at fast/apps/${name}`,
    );
  }
  await expect(
    driver.makeData("fast/apps", "other", "another-mark"),
  ).rejects.toThrow("already has something");
  for (const name of ["", "../x", "a/b", "A", "x".repeat(61), "ix-apps"]) {
    await expect(driver.makeData("fast/apps", name, mark)).rejects.toThrow(
      "can't be used",
    );
  }
  await expect(driver.makeData("fast", "new", mark)).rejects.toThrow(
    "can't go to fast",
  );
  expect(changes(server)).toEqual([]);
});

test("data that isn't mounted is not given to an app", async () => {
  const { driver } = await start([
    dataset(jellyfin.id, { extras: ours(jellyfin.id, { unmounted: true }) }),
  ]);
  await expect(driver.makeData("fast/apps", "jellyfin", mark)).rejects.toThrow(
    "nothing can be saved in it",
  );
});

test("the data of an app is found only when it is apart from everything else", async () => {
  const { driver } = await start([
    dataset(jellyfin.id, { extras: { guid: jellyfin.stamp } }),
    dataset("fast/apps/nested", {}, [dataset("fast/apps/nested/db")]),
    dataset("fast/apps/hiding", { hidden: 5 }),
    dataset("fast/apps/copied", { extras: { origin: "fast/apps/x@y" } }),
    dataset("fast/apps/locked", { extras: { locked: true } }),
    dataset("fast/apps/away", { extras: { unmounted: true } }),
  ]);
  const { path } = jellyfin;
  expect(await driver.findData("jellyfin", ["/etc", `${path}/config`])).toEqual(
    jellyfin,
  );
  expect(await driver.findData("jellyfin", [path])).toEqual(jellyfin);
  for (const folder of [`${path}-old`, `${path}/../x`, "/mnt/fast/apps"]) {
    expect(await driver.findData("jellyfin", [folder])).toBeUndefined();
  }
  // Snapshots don't have what is in the dataset inside, so putting one back would remove it.
  for (const name of ["nested", "hiding", "copied", "locked", "away"]) {
    const folders = [`/mnt/fast/apps/${name}`];
    expect(await driver.findData(name, folders)).toBeUndefined();
  }
});

test("only data that is gone has no size", async () => {
  const { driver, state } = await start();
  expect(await driver.measureData(jellyfin)).toEqual({
    usedBytes: 300,
    freeBytes: 700,
  });
  const anew = { ...jellyfin, stamp: "7000000000000000124" };
  expect(await driver.measureData(anew)).toBeUndefined();
  expect(
    await driver.measureData({ ...jellyfin, id: "fast/apps/x" }),
  ).toBeUndefined();
  state.datasets = [];
  await expect(driver.measureData(jellyfin)).rejects.toThrow(
    "The storage pool fast on Home server isn't available right now.",
  );
});

test("deleting takes the data with its snapshots, and a second time is fine", async () => {
  const { driver, server, state } = await start();
  state.copies = [
    { id: `${jellyfin.id}@auto-2026-05-30_10-00` },
    { id: "fast/apps/immich@auto-2026-05-30_10-00" },
  ];
  await driver.deleteData(jellyfin, mark);
  expect(find(server, jellyfin.id)).toBeUndefined();
  expect(state.copies).toHaveLength(1);
  await driver.deleteData(jellyfin, mark);
  expect(changes(server)).toEqual(["pool.dataset.delete"]);
});

const id = jellyfin.id;
const refusals: [string, FakeDataset, string, Partial<AppData>?][] = [
  ["has no mark", dataset(id, { extras: { guid: jellyfin.stamp } }), "isn't"],
  [
    "has another mark",
    dataset(id, {
      extras: ours(id, {
        properties: { "snakeden:dataset": id, "snakeden:mark": "x" },
      }),
    }),
    "isn't what SnakeDen made",
  ],
  [
    "only inherited its marks or was renamed",
    dataset(id, { extras: ours("fast/apps") }),
    "isn't what SnakeDen made",
  ],
  // The last digit is beyond what a number in JavaScript can hold.
  [
    "was made anew",
    dataset(id, { extras: ours(id, { guid: "7000000000000000124" }) }),
    "made anew",
  ],
  [
    "is locked",
    dataset(id, { extras: ours(id, { locked: true }) }),
    "is locked",
  ],
  [
    "is somewhere else",
    dataset(id, { extras: ours(id) }),
    "isn't at /mnt/fast/other anymore",
    { path: "/mnt/fast/other" },
  ],
  [
    "isn't mounted",
    dataset(id, { extras: ours(id, { unmounted: true }) }),
    "aren't there right now",
  ],
  [
    "contains another dataset",
    dataset(id, { extras: ours(id) }, [dataset(`${id}/photos`)]),
    "contains other datasets (photos)",
  ],
  [
    "contains a dataset that TrueNAS hides",
    dataset(id, { hidden: 5, extras: ours(id) }),
    "contains other datasets",
  ],
];
for (const [reason, entry, message, changed] of refusals) {
  test(`nothing is deleted when the data ${reason}`, async () => {
    const { driver, server } = await start([entry]);
    await expect(
      driver.deleteData({ ...jellyfin, ...changed }, mark),
    ).rejects.toThrow(message);
    expect(changes(server)).toEqual([]);
  });
}

test("a whole pool and the folder of all apps are never deleted", async () => {
  const { driver, server, state } = await start([]);
  state.datasets = [
    dataset("fast", { extras: ours("fast") }, [
      dataset("fast/apps", { extras: ours("fast/apps") }),
    ]),
  ];
  const { stamp } = jellyfin;
  await expect(
    driver.deleteData({ id: "fast", path: "/mnt/fast", stamp }, mark),
  ).rejects.toThrow("is a whole storage pool");
  await expect(
    driver.deleteData({ id: "fast/apps", path: "/mnt/fast/apps", stamp }, mark),
  ).rejects.toThrow("the folder for the data of all apps");
  await expect(driver.deleteData(jellyfin, "")).rejects.toThrow("empty");
  expect(changes(server)).toEqual([]);
});

test("shares and tasks stop a deletion before TrueNAS removes them", async () => {
  const { driver, server, state } = await start();
  state.attachments = [
    { type: "NFS Share", path: `${jellyfin.path}/media` },
    { type: "Snapshot Task", path: jellyfin.path },
    { type: "SMB Share", path: "/mnt/fast/apps/jellyfin-old" },
  ];
  await expect(driver.deleteData(jellyfin, mark)).rejects.toThrow(
    "for something else: NFS share, Snapshot task. Remove that",
  );
  expect(state.attachments).toHaveLength(3);
  expect(changes(server)).toEqual([]);
});

test("a deletion stops when someone else made something from a snapshot", async () => {
  const { driver, server, state } = await start();
  state.copies = [{ id: `${jellyfin.id}@monday` }];
  const child = dataset("fast/mine", {
    extras: { origin: `${jellyfin.id}@monday` },
  });
  state.datasets[0]!.children.push(child);
  await expect(driver.deleteData(jellyfin, mark)).rejects.toThrow(
    "fast/mine on Home server was made from a copy",
  );
  expect(changes(server)).toEqual([]);
});

test("a dataset that changes during the checks is looked at again before it goes", async () => {
  const { driver, server } = await start();
  const asked = server.methods["pool.dataset.attachments"] as unknown as (
    id: string,
  ) => unknown;
  server.methods["pool.dataset.attachments"] = ((name: string) => {
    find(server, jellyfin.id)!.extras!.guid = "7000000000000000124";
    return asked(name);
  }) as never;
  await expect(driver.deleteData(jellyfin, mark)).rejects.toThrow("made anew");
  expect(changes(server)).toEqual([]);
});

test("a folder that is still in use for a moment is deleted a little later", async () => {
  const { driver, server, state } = await start();
  state.busy = { [jellyfin.id]: 2 };
  await driver.deleteData(jellyfin, mark);
  expect(find(server, jellyfin.id)).toBeUndefined();

  const other = await start();
  other.state.busy = { [jellyfin.id]: 1000 };
  await expect(other.driver.deleteData(jellyfin, mark)).rejects.toThrow(
    "Something on Home server still uses these files.",
  );
});

test("an older copy is shown read-only and leaves nothing behind", async () => {
  const { driver, server, state } = await start([
    dataset(jellyfin.id, {
      own: 300,
      extras: ours(jellyfin.id, {
        properties: {
          "snakeden:dataset": jellyfin.id,
          "snakeden:mark": mark,
          acltype: "nfsv4",
          aclmode: "passthrough",
        },
      }),
    }),
  ]);
  await driver.takeSnapshot(jellyfin, before);
  await driver.takeSnapshot(jellyfin, before);
  expect(await driver.hasSnapshot(jellyfin, before)).toBe(true);
  expect(await driver.hasSnapshot(jellyfin, "snakeden-other")).toBe(false);

  const folder = await driver.openSnapshot(jellyfin, before);
  expect(folder).toBe("/mnt/fast/apps/jellyfin-snakeden-undo");
  expect(await driver.openSnapshot(jellyfin, before)).toBe(folder);
  // Without the same kind of ACL, the files would have other permissions.
  expect(server.callsTo("pool.snapshot.clone")).toEqual([
    [
      {
        snapshot: `${jellyfin.id}@${before}`,
        dataset_dst: "fast/apps/jellyfin-snakeden-undo",
        dataset_properties: {
          readonly: "on",
          acltype: "nfsv4",
          aclmode: "passthrough",
          aclinherit: "passthrough",
          "snakeden:dataset": "fast/apps/jellyfin-snakeden-undo",
          "snakeden:undo": `${jellyfin.id}@${before}`,
        },
      },
    ],
  ]);
  expect(await driver.findData("jellyfin-snakeden-undo", [folder])).toBe(
    undefined,
  );

  await driver.closeSnapshot(jellyfin, before);
  await driver.closeSnapshot(jellyfin, before);
  expect(find(server, "fast/apps/jellyfin-snakeden-undo")).toBeUndefined();
  await driver.deleteSnapshot(jellyfin, before);
  await driver.deleteSnapshot(jellyfin, before);
  expect(state.copies).toEqual([]);
  expect(find(server, jellyfin.id)).toBeDefined();
  expect(state.slowQueries).toBe(0);
});

test("a copy of another moment is never shown as the wanted one", async () => {
  const { driver, server } = await start();
  await driver.takeSnapshot(jellyfin, before);
  await driver.takeSnapshot(jellyfin, "snakeden-later");
  await driver.openSnapshot(jellyfin, before);
  await driver.openSnapshot(jellyfin, "snakeden-later");
  expect(find(server, `${jellyfin.id}-snakeden-undo`)?.extras?.origin).toBe(
    `${jellyfin.id}@snakeden-later`,
  );
});

test("a copy whose files can't be seen is an error and not an empty folder", async () => {
  const { driver, server } = await start();
  await driver.takeSnapshot(jellyfin, before);
  const clone = server.methods["pool.snapshot.clone"] as unknown as (
    data: object,
  ) => unknown;
  server.methods["pool.snapshot.clone"] = ((data: object) => {
    clone(data);
    find(server, `${jellyfin.id}-snakeden-undo`)!.extras!.unmounted = true;
    return true;
  }) as never;
  await expect(driver.openSnapshot(jellyfin, before)).rejects.toThrow(
    "couldn't show the files of the copy",
  );
  expect(find(server, `${jellyfin.id}-snakeden-undo`)).toBeUndefined();
});

test("a dataset that only looks like an opened copy is left alone", async () => {
  const undo = `${jellyfin.id}-snakeden-undo`;
  const origin = `${jellyfin.id}@${before}`;
  const own = { "snakeden:dataset": undo, "snakeden:undo": origin };
  for (const extras of [
    { properties: { ...own, readonly: "on" } },
    { origin, properties: { readonly: "on" } },
    { origin: `fast/apps/x@${before}`, properties: { ...own, readonly: "on" } },
    // Someone made it writable, so it can have files of its own.
    { origin, properties: own },
  ]) {
    const { driver, server, state } = await start([
      dataset(jellyfin.id, { extras: ours(jellyfin.id) }),
      dataset(undo, { extras }),
    ]);
    state.copies = [
      {
        id: origin,
        properties: { "snakeden:taken-from": jellyfin.stamp },
      },
    ];
    for (const method of ["openSnapshot", "closeSnapshot"] as const) {
      await expect(driver[method](jellyfin, before)).rejects.toThrow(
        "SnakeDen didn't make for this",
      );
    }
    expect(changes(server)).toEqual([]);
  }
});

test("only snapshots that the den took of this data are opened or deleted", async () => {
  const { driver, server, state } = await start();
  state.copies = [
    { id: `${jellyfin.id}@auto-2026-05-30_10-00` },
    { id: `${jellyfin.id}@${before}` },
  ];
  await expect(
    driver.deleteSnapshot(jellyfin, "auto-2026-05-30_10-00"),
  ).rejects.toThrow("isn't a copy that SnakeDen made");
  for (const name of ["snakeden-a@b", "snakeden-a,b", "snakeden-a%b", ""]) {
    await expect(driver.deleteSnapshot(jellyfin, name)).rejects.toThrow(
      "isn't a copy that SnakeDen made",
    );
  }
  for (const method of [
    "takeSnapshot",
    "openSnapshot",
    "deleteSnapshot",
  ] as const) {
    await expect(driver[method](jellyfin, before)).rejects.toThrow(
      "isn't one that SnakeDen made of this",
    );
  }
  expect(await driver.hasSnapshot(jellyfin, before)).toBe(false);
  expect(changes(server)).toEqual([]);
});

test("putting files back is refused when a dataset inside would lose its own", async () => {
  const { driver, server } = await start();
  await driver.takeSnapshot(jellyfin, before);
  find(server, jellyfin.id)!.children.push(dataset(`${jellyfin.id}/photos`));
  await expect(driver.openSnapshot(jellyfin, before)).rejects.toThrow(
    "contains other datasets by now",
  );
});

test("nothing touches data that was made anew under the same name", async () => {
  const { driver, server } = await start();
  await driver.takeSnapshot(jellyfin, before);
  const old = { ...jellyfin, stamp: "1" };
  const sent = changes(server).length;
  for (const method of [
    "takeSnapshot",
    "hasSnapshot",
    "openSnapshot",
    "closeSnapshot",
    "deleteSnapshot",
  ] as const) {
    await expect(driver[method](old, before)).rejects.toThrow("was made anew");
  }
  expect(changes(server)).toHaveLength(sent);
});

test("a leftover opened copy doesn't block deleting", async () => {
  const { driver, server, state } = await start();
  await driver.takeSnapshot(jellyfin, before);
  await driver.openSnapshot(jellyfin, before);
  // A task for the parent folder takes one of everything in it.
  state.copies.push({ id: `${jellyfin.id}-snakeden-undo@auto-1` });
  await driver.deleteSnapshot(jellyfin, before);
  expect(state.copies).toEqual([]);

  await driver.takeSnapshot(jellyfin, before);
  await driver.openSnapshot(jellyfin, before);
  await driver.deleteData(jellyfin, mark);
  expect(find(server, "fast/apps")?.children).toEqual([]);
});

test("a change whose answer got lost is not sent again", async () => {
  const { driver, server } = await start();
  loseAnswer(server, "pool.dataset.create");
  const made = await driver.makeData("fast/apps", "immich", mark);
  loseAnswer(server, "pool.snapshot.create");
  await driver.takeSnapshot(made, before);
  loseAnswer(server, "pool.snapshot.clone");
  await driver.openSnapshot(made, before);
  loseAnswer(server, "pool.dataset.delete");
  await driver.closeSnapshot(made, before);
  loseAnswer(server, "pool.snapshot.delete");
  await driver.deleteSnapshot(made, before);
  loseAnswer(server, "pool.dataset.delete");
  await driver.deleteData(made, mark);
  expect(changes(server)).toEqual([
    "pool.dataset.create",
    "pool.snapshot.create",
    "pool.snapshot.clone",
    "pool.dataset.delete",
    "pool.snapshot.delete",
    "pool.dataset.delete",
  ]);
});

test("a change that never arrived is an error, and the next try does it", async () => {
  const { driver, server } = await start();
  loseAnswer(server, "pool.dataset.delete", false);
  await expect(driver.deleteData(jellyfin, mark)).rejects.toThrow(
    "stopped answering before this was done",
  );
  expect(changes(server)).toEqual(["pool.dataset.delete"]);
  await driver.deleteData(jellyfin, mark);
  expect(find(server, jellyfin.id)).toBeUndefined();
});

test("a missing role is named", async () => {
  const { driver } = await start(undefined, ({ state }) => {
    state.roles = ["DATASET_WRITE"];
  });
  await expect(driver.takeSnapshot(jellyfin, before)).rejects.toThrow(
    'The user "snakeden" isn\'t allowed to do this on Home server. Add the role "Snapshot Write" to it in TrueNAS, then try again.',
  );
  await expect(driver.deleteData(jellyfin, mark)).rejects.toThrow(
    '"Dataset Delete"',
  );
});

const allRoles = [
  "DATASET_WRITE",
  "DATASET_DELETE",
  "SNAPSHOT_WRITE",
  "SNAPSHOT_DELETE",
];
const existing = [jellyfin.path];

test("without every right for it, app data is left out, so updates work as before", async () => {
  for (const roles of [
    [],
    ["VM_WRITE"],
    ...allRoles.map((role) => allRoles.filter((other) => other !== role)),
  ]) {
    const { driver, server } = await start(undefined, ({ state }) => {
      state.roles = roles;
    });
    expect(await driver.findData("jellyfin", existing)).toBeUndefined();
    server.stop();
    // Also when TrueNAS is away, which didn't matter for updates before either.
    expect(await driver.findData("jellyfin", existing)).toBeUndefined();
  }
});

test("rights that can't be read count as missing", async () => {
  for (const answer of [
    () => {
      throw new FakeError("EFAULT", "The database is locked");
    },
    () => new Promise(() => {}),
  ]) {
    const { driver } = await start(undefined, ({ methods }) => {
      methods["auth.me"] = answer;
    });
    expect(await driver.findData("jellyfin", existing)).toBeUndefined();
    await expect(driver.dataPlaces()).rejects.toThrow("Add these roles");
  }
});

test("a full admin needs no other role, and the rights are asked once", async () => {
  const { driver, server } = await start(undefined, ({ state }) => {
    state.roles = ["FULL_ADMIN"];
  });
  expect(await driver.findData("jellyfin", existing)).toEqual(jellyfin);
  expect(await driver.dataPlaces()).toHaveLength(1);
  expect(server.callsTo("auth.me")).toHaveLength(1);
});

test("someone with the rights hears when TrueNAS is away, instead of losing the copy", async () => {
  const { driver, server } = await start();
  expect(await driver.findData("jellyfin", existing)).toEqual(jellyfin);
  server.stop();
  await expect(driver.findData("jellyfin", existing)).rejects.toThrow(
    "can't be reached right now",
  );
});

test("an install names the missing roles and works right after they were added", async () => {
  const { driver, server, state } = await start(undefined, (one) => {
    one.state.roles = ["DATASET_WRITE", "SNAPSHOT_WRITE"];
  });
  const message =
    'The user "snakeden" isn\'t allowed to look after app data on Home server. Add these roles to it in TrueNAS, then try again: Dataset Delete, Snapshot Delete.';
  await expect(driver.dataPlaces()).rejects.toThrow(message);
  await expect(driver.makeData("fast/apps", "immich", mark)).rejects.toThrow(
    message,
  );
  expect(changes(server)).toEqual([]);

  state.roles = allRoles;
  expect(await driver.dataPlaces()).toHaveLength(1);
  await driver.makeData("fast/apps", "immich", mark);
  expect(server.connections).toBe(1);
});
