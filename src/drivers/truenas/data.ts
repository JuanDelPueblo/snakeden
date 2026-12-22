import { posix } from "node:path";
import {
  type AppData,
  type DataDriver,
  type DataPlace,
  type Driver,
  Problem,
} from "../../core/drivers.ts";
import {
  appFoldersIn,
  appName,
  lastPart,
  undoSuffix,
} from "../../zfs/contents.ts";
import { copyTargets } from "./reader.ts";
import {
  AnswerLate,
  type Call,
  ConnectionLost,
  type Rpc,
  RpcError,
  sessionEnded,
} from "./rpc.ts";
import type { Replication } from "./tasks.ts";
import type { Link, VmPace } from "./vms.ts";
import { cleanReason, sentenceCase } from "./words.ts";

type Property<Value> = { parsed: Value; rawvalue: string };

/** An entry of `pool.dataset.query` with `flat: false` (plugins/pool_/dataset_query_utils.py). */
type Dataset = {
  id: string;
  type: string;
  mountpoint: string | null;
  locked: boolean;
  /**
   * A random number from when it was made. It never changes, not even with the name. It has more digits
   * than a number in JavaScript, so only `rawvalue` is right.
   */
  guid: Property<number>;
  /** Children and clones show those of their parent too, without a hint that they are inherited. */
  user_properties: Record<string, { value: string }>;
  available: Property<number>;
  referenced: Property<number>;
  usedbychildren: Property<number>;
  /** The snapshot that a clone was made from. Empty for others. `value` would be in capitals. */
  origin: Property<string>;
  readonly: Property<boolean>;
  acltype?: Property<string>;
  aclmode?: Property<string>;
  aclinherit?: Property<string>;
  children: Dataset[];
};

const properties = [
  "guid",
  "mountpoint",
  "available",
  "referenced",
  "usedbychildren",
  "origin",
  "readonly",
  "acltype",
  "aclmode",
  "aclinherit",
  // Without this one, the reply doesn't say what is locked.
  "encryption",
];

/** Holds the dataset's own id, because a mark that was inherited has the id of another one. */
const ownId = "snakeden:dataset";
const ownMark = "snakeden:mark";
/** On the opened copy: the snapshot that it shows. */
const undoOf = "snakeden:undo";
/** On a snapshot: the stamp of the data that it was taken from. */
const takenFrom = "snakeden:taken-from";

/** Which role in TrueNAS allows a change (`role_prefix` and `roles` in plugins/pool_). */
const roles: Record<string, string> = {
  "pool.dataset.create": "Dataset Write",
  "pool.dataset.delete": "Dataset Delete",
  "pool.snapshot.create": "Snapshot Write",
  "pool.snapshot.clone": "Snapshot Write",
  "pool.snapshot.delete": "Snapshot Delete",
};

/** What looking after data takes. With only some of them, the den couldn't finish what it begins. */
const neededRoles = {
  DATASET_WRITE: "Dataset Write",
  DATASET_DELETE: "Dataset Delete",
  SNAPSHOT_WRITE: "Snapshot Write",
  SNAPSHOT_DELETE: "Snapshot Delete",
};

/** A connection that is lost again this many times in one read won't get better by waiting. */
const mostTries = 5;

/**
 * Keeps the data of each app in a dataset of its own. Every change is sent once. When its answer is
 * lost, or is an error, only what TrueNAS shows afterwards says whether it happened.
 */
export function createData(options: {
  link: Link;
  machine: string;
  username: string;
  /** Logs in again on the same connection, because TrueNAS gives new roles only to a new login. */
  renewLogin: (call: Call) => Promise<void>;
  pace: Pick<VmPace, "lookEveryMs" | "reconnectMs" | "startMs" | "answerMs">;
}): Omit<DataDriver, keyof Driver | "dataOf"> {
  const { link, machine, username, renewLogin, pace } = options;

  function explain(error: unknown, method: string): unknown {
    if (error instanceof AnswerLate) {
      return new Problem(
        `${machine} takes too long to answer. Try again later.`,
        504,
        { cause: error },
      );
    }
    if (!(error instanceof RpcError)) return error;
    if (sessionEnded(error)) {
      return new Problem(
        `${machine} has ended the login. Try again in a few minutes.`,
        503,
        { cause: error },
      );
    }
    if (error.errname === "EACCES") {
      return new Problem(
        `The user "${username}" isn't allowed to do this on ${machine}. Add the role "${roles[method] ?? "Readonly Admin"}" to it in TrueNAS, then try again.`,
        403,
        { cause: error },
      );
    }
    if (error.errname === "EBUSY") {
      return new Problem(
        `Something on ${machine} still uses these files. Stop it, then try again.`,
        409,
        { cause: error },
      );
    }
    // Without the name of the field that stands in front of it in the message.
    const reason = error.extra[0]?.[1] ?? error.message;
    return new Problem(`${machine} refused: ${cleanReason(reason)}`, 502, {
      cause: error,
    });
  }

  async function connection(patienceMs = pace.reconnectMs): Promise<Rpc> {
    const rpc = await link.wait(patienceMs);
    if (rpc) return rpc;
    throw new Problem(
      `${machine} can't be reached right now. Try again when it's back.`,
      503,
    );
  }

  /** Reads through a lost connection. Only for methods that change nothing. */
  async function read<Result>(
    method: string,
    params: unknown[],
  ): Promise<Result> {
    for (let tries = 1; ; tries++) {
      const rpc = await connection();
      try {
        return await rpc.call<Result>(method, params);
      } catch (error) {
        if (!(error instanceof ConnectionLost)) throw explain(error, method);
        if (tries >= mostTries) {
          throw new Problem(
            `The connection to ${machine} keeps breaking. Try again later.`,
            503,
          );
        }
      }
    }
  }

  /** Sends a change once and ends when `happened` says that it is done. */
  async function change(
    method: string,
    params: unknown[],
    happened: () => Promise<boolean>,
  ): Promise<void> {
    const rpc = await connection();
    try {
      await rpc.call(method, params, pace.answerMs);
      return;
    } catch (error) {
      if (!(error instanceof ConnectionLost || error instanceof AnswerLate)) {
        if (error instanceof RpcError && (await happened())) return;
        throw explain(error, method);
      }
    }
    // TrueNAS goes on with a change after the connection has ended.
    const deadline = Date.now() + pace.startMs;
    while (!(await happened())) {
      if (Date.now() > deadline) {
        throw new Problem(
          `${machine} stopped answering before this was done. Try again.`,
          504,
        );
      }
      await Bun.sleep(pace.lookEveryMs);
    }
  }

  // What the user may do

  let checked: Rpc | undefined;
  /** The names of the roles that were missing when it was last possible to look. */
  let lastMissing: string[] | undefined;

  /** Asks once per connection, because the roles of a login never change. */
  async function missingRoles(rpc: Rpc): Promise<string[]> {
    if (checked === rpc && lastMissing) return lastMissing;
    try {
      // `me` in plugins/auth.py. It has the inherited roles too, and Python's sets arrive as `$set`.
      const { privilege } = await rpc.call<{
        privilege: { roles: { $set: string[] } };
      }>("auth.me", [], Math.min(pace.answerMs, 10_000));
      const has = new Set(privilege.roles.$set);
      lastMissing = has.has("FULL_ADMIN")
        ? []
        : Object.entries(neededRoles)
            .filter(([role]) => !has.has(role))
            .map(([, name]) => name);
      checked = rpc;
      return lastMissing;
    } catch {
      return lastMissing ?? Object.values(neededRoles);
    }
  }

  async function checkRoles(rpc: Rpc) {
    if ((await missingRoles(rpc)).length === 0) return;
    // The person may just have added them.
    checked = undefined;
    await renewLogin(rpc.call).catch(() => {});
    const missing = await missingRoles(rpc);
    if (missing.length === 0) return;
    throw new Problem(
      `The user "${username}" isn't allowed to look after app data on ${machine}. Add ${missing.length === 1 ? "this role" : "these roles"} to it in TrueNAS, then try again: ${missing.join(", ")}.`,
      409,
    );
  }

  // What TrueNAS has now

  async function readTree(): Promise<Dataset[]> {
    return read<Dataset[]>("pool.dataset.query", [
      [],
      { extra: { flat: false, properties } },
    ]);
  }

  /** Undefined when it doesn't exist. A pool that is missing hides its datasets, which isn't the same. */
  function findIn(tree: Dataset[], id: string): Dataset | undefined {
    const [pool] = id.split("/");
    if (!tree.some((root) => root.id === pool)) {
      throw new Problem(
        `The storage pool ${pool} on ${machine} isn't available right now. Look at it on the TrueNAS page, then try again.`,
        503,
      );
    }
    return all(tree).find((dataset) => dataset.id === id);
  }

  async function look(id: string): Promise<Dataset | undefined> {
    return findIn(await readTree(), id);
  }

  /** The data of an app is never a whole pool. */
  function checkId({ id }: AppData) {
    if (!id.includes("/")) {
      throw new Problem(`${id} is a whole storage pool, not one app.`, 409);
    }
  }

  /** Throws when something else has taken the place of the data, or when its files aren't in reach. */
  function checkSame(dataset: Dataset, { id, path, stamp }: AppData) {
    if (dataset.guid.rawvalue !== stamp) {
      throw new Problem(
        `The data at ${id} on ${machine} was made anew since SnakeDen last used it. SnakeDen won't touch it. Look at it on the TrueNAS page.`,
        409,
      );
    }
    if (dataset.locked || dataset.mountpoint !== path) {
      throw new Problem(
        `The data of ${appName(id)} on ${machine} ${dataset.locked ? "is locked" : `isn't at ${path} anymore`}. Look at ${id} on the TrueNAS page, then try again.`,
        409,
      );
    }
  }

  async function checkMounted(data: AppData) {
    if (await isMounted(data.path)) return;
    throw new Problem(
      `The files of ${appName(data.id)} on ${machine} aren't there right now. Look at ${data.id} on the TrueNAS page, then try again.`,
      409,
    );
  }

  /** Undefined when it's gone. */
  async function lookAtData(data: AppData): Promise<Dataset | undefined> {
    checkId(data);
    const dataset = await look(data.id);
    if (!dataset) return;
    checkSame(dataset, data);
    await checkMounted(data);
    return dataset;
  }

  function gone({ id }: AppData): Problem {
    return new Problem(
      `${machine} doesn't have the data of ${appName(id)} anymore.`,
      404,
    );
  }

  /** Where replication tasks put copies. Whatever isn't in the original is lost there. */
  async function readCopies(): Promise<ReturnType<typeof copyTargets>> {
    return copyTargets(
      await read<Replication[]>("replication.query", [
        [],
        { select: ["transport", "direction", "target_dataset"] },
      ]),
    );
  }

  /** Undefined when nothing is there. */
  async function stat(
    path: string,
  ): Promise<{ is_mountpoint: boolean } | undefined> {
    try {
      return await read("filesystem.stat", [path]);
    } catch (error) {
      const cause = error instanceof Problem ? error.cause : undefined;
      if (cause instanceof RpcError && cause.errname === "ENOENT") return;
      throw error;
    }
  }

  /** Without this, an app or a job would work in the empty folder where the files should appear. */
  async function isMounted(path: string): Promise<boolean> {
    return (await stat(path))?.is_mountpoint === true;
  }

  /** "foreign" when the den didn't take it from this data. */
  async function findSnapshot(
    id: string,
    { stamp }: AppData,
  ): Promise<"ours" | "foreign" | undefined> {
    // Any other filter makes TrueNAS read every snapshot that it has (`query` in plugins/zfs_/snapshot.py).
    const [snapshot] = await read<
      { properties: Record<string, { value: string }> }[]
    >("pool.snapshot.query", [
      [["id", "=", id]],
      { select: ["id", "properties"], extra: { properties: ["creation"] } },
    ]);
    if (!snapshot) return;
    return snapshot.properties[takenFrom]?.value === stamp ? "ours" : "foreign";
  }

  function foreignSnapshot(id: string): Problem {
    return new Problem(
      `The copy ${id} on ${machine} isn't one that SnakeDen made of this data, so it wasn't touched.`,
      409,
    );
  }

  // Changes

  async function readPlaces(): Promise<(DataPlace & { missing?: true })[]> {
    const tree = await readTree();
    const copies = await readCopies();
    const places = appFoldersIn(tree, copies)
      .filter(hasFolder)
      .filter((folder) => !folder.locked && !folder.readonly.parsed)
      .map((folder) => ({
        id: folder.id,
        path: folder.mountpoint,
        freeBytes: folder.available.parsed,
        apps: folder.children.filter(
          (child) => child.type !== "VOLUME" && !child.id.endsWith(undoSuffix),
        ).length,
      }))
      .sort((a, b) => b.apps - a.apps || b.freeBytes - a.freeBytes)
      .map(({ id, path, freeBytes }) => ({ id, path, freeBytes }));
    if (places.length > 0) return places;

    const pools = await read<{ name: string; healthy: boolean }[]>(
      "pool.query",
      [[], { select: ["name", "healthy"] }],
    );
    const healthy = new Set(
      pools.filter((pool) => pool.healthy).map((pool) => pool.name),
    );
    const possible = await Promise.all(
      tree
        .filter(hasFolder)
        .filter(
          (root) =>
            healthy.has(root.id) &&
            !root.locked &&
            !root.readonly.parsed &&
            !copies.has(root.id) &&
            !copies.has(`${root.id}/apps`) &&
            !root.children.some((child) => child.id === `${root.id}/apps`),
        )
        .map(async (root) => {
          const path = `${root.mountpoint}/apps`;
          // TrueNAS makes no dataset where a plain folder is.
          if (await stat(path)) return [];
          const freeBytes = root.available.parsed;
          return [
            { id: `${root.id}/apps`, path, freeBytes, missing: true as const },
          ];
        }),
    );
    return possible.flat().sort((a, b) => b.freeBytes - a.freeBytes);
  }

  /** TrueNAS deletes shares and tasks before it tries to delete the dataset, so there must be none. */
  async function checkUnused(id: string) {
    const users = await read<{ type: string; attachments: string[] }[]>(
      "pool.dataset.attachments",
      [id],
    );
    if (users.length === 0) return;
    const kinds = [...new Set(users.map(({ type }) => sentenceCase(type)))];
    throw new Problem(
      `TrueNAS still uses the data of ${appName(id)} for something else: ${kinds.join(", ")}. Remove that on the TrueNAS page first, or it would be deleted too.`,
      409,
    );
  }

  /**
   * Deletes one dataset if it exists. `prepare` asks everything else that matters, so that nothing comes
   * between the last look at the dataset and the deletion. The check that it returns throws when the
   * dataset may not be deleted.
   */
  async function destroy(
    id: string,
    prepare: () => Promise<{
      check: (dataset: Dataset, tree: Dataset[]) => void;
      withSnapshots: boolean;
    }>,
  ) {
    const deadline = Date.now() + pace.startMs;
    for (;;) {
      if (!(await look(id))) return;
      await checkUnused(id);
      const { check, withSnapshots: recursive } = await prepare();
      const tree = await readTree();
      const dataset = findIn(tree, id);
      if (!dataset) return;
      check(dataset, tree);
      if (hasInner(dataset)) {
        const names = dataset.children.map((child) => lastPart(child.id));
        throw new Problem(
          `The data of ${appName(id)} contains other datasets${names.length > 0 ? ` (${names.join(", ")})` : ""}, which would be deleted too. Remove them on the TrueNAS page first.`,
          409,
        );
      }
      checkNoClones(dataset, tree);
      try {
        return await change(
          "pool.dataset.delete",
          [id, { recursive, force: false }],
          async () => !(await look(id)),
        );
      } catch (error) {
        // A container that has just ended can hold on to its folders for a moment.
        const cause = error instanceof Problem ? error.cause : undefined;
        const busy = cause instanceof RpcError && cause.errname === "EBUSY";
        if (!busy || Date.now() > deadline) throw error;
        await Bun.sleep(pace.lookEveryMs);
      }
    }
  }

  async function closeUndo(data: AppData): Promise<void> {
    const id = data.id + undoSuffix;
    await destroy(id, async () => {
      // Listing only names is the one fast way to ask for a whole dataset. A task for the parent
      // folder can have taken some. They show only what the original has too.
      const snapshots = await read<unknown[]>("pool.snapshot.query", [
        [["dataset", "=", id]],
        { select: ["name"] },
      ]);
      return {
        withSnapshots: snapshots.length > 0,
        check: (dataset) => {
          if (!isUndo(dataset, data)) throw nameTaken(id);
        },
      };
    });
  }

  /** Looks at one snapshot, or at all of them. */
  function checkNoClones(dataset: Dataset, tree: Dataset[], snapshot?: string) {
    const clone = all(tree).find(({ origin }) =>
      snapshot
        ? origin.parsed === `${dataset.id}@${snapshot}`
        : origin.parsed.startsWith(`${dataset.id}@`),
    );
    if (!clone) return;
    throw new Problem(
      `${clone.id} on ${machine} was made from a copy of the data of ${appName(dataset.id)} and needs it. Remove it on the TrueNAS page first.`,
      409,
    );
  }

  function nameTaken(id: string): Problem {
    return new Problem(
      `${machine} already has something at ${id} that SnakeDen didn't make for this. Rename or remove it on the TrueNAS page, or choose another name.`,
      409,
    );
  }

  /** Questions are asked while a person waits, so they don't wait for a connection. */
  const reachable = () => connection(0);

  return {
    async dataPlaces() {
      await checkRoles(await reachable());
      const places = await readPlaces();
      return places.map(({ id, path, freeBytes }) => ({ id, path, freeBytes }));
    },

    async makeData(place, name, mark) {
      checkMark(mark);
      // Names that begin so are for TrueNAS itself (`internal_datasets_filters` in plugins/pool_/dataset.py).
      const allowed =
        /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(name) &&
        name.length <= 60 &&
        !name.endsWith(undoSuffix) &&
        !/^ix-app(s|lications)/.test(name);
      if (!allowed) {
        throw new Problem(
          `The name ${JSON.stringify(name)} can't be used on ${machine}. Use at most 60 lower case letters, digits and dashes.`,
          422,
        );
      }
      await checkRoles(await connection());
      const chosen = (await readPlaces()).find((entry) => entry.id === place);
      if (!chosen) {
        throw new Problem(
          `App data can't go to ${place} on ${machine} anymore. Look at the plan again.`,
          409,
        );
      }
      const id = `${place}/${name}`;
      const isOurs = (dataset: Dataset | undefined) =>
        dataset !== undefined && hasMarks(dataset, mark);

      const existing = await look(id);
      if (existing && !isOurs(existing)) throw nameTaken(id);
      if (!existing) {
        if (await stat(`${chosen.path}/${name}`)) throw nameTaken(id);
        if (chosen.missing) {
          await change(
            "pool.dataset.create",
            [{ name: place, share_type: "GENERIC" }],
            async () => (await look(place)) !== undefined,
          );
        }
        await change(
          "pool.dataset.create",
          [
            {
              name: id,
              share_type: "GENERIC",
              user_properties: [
                { key: ownId, value: id },
                { key: ownMark, value: mark },
              ],
            },
          ],
          async () => isOurs(await look(id)),
        );
      }

      const made = await look(id);
      if (!made || !isOurs(made)) throw nameTaken(id);
      if (
        made.locked ||
        !hasFolder(made) ||
        made.readonly.parsed ||
        made.origin.parsed !== "" ||
        !(await isMounted(made.mountpoint))
      ) {
        throw new Problem(
          `The folder for ${name} exists on ${machine}, but nothing can be saved in it. Look at ${id} on the TrueNAS page.`,
          409,
        );
      }
      return { id, path: made.mountpoint, stamp: made.guid.rawvalue };
    },

    async findData(name, folders) {
      // Updates ask this, and they must work without the rights as if there was no TrueNAS. Until the
      // first connection nobody knows the rights, so it gets a moment and then counts as without.
      const rpc = await link.wait(lastMissing ? 0 : pace.startMs);
      const missing = rpc ? await missingRoles(rpc) : lastMissing;
      if (!missing || missing.length > 0) return;
      await reachable();
      const tree = await readTree();
      const candidates = appFoldersIn(tree, await readCopies())
        .flatMap((folder) => folder.children)
        .filter(hasFolder)
        .filter(
          (dataset) =>
            lastPart(dataset.id) === name &&
            dataset.type !== "VOLUME" &&
            !dataset.locked &&
            !dataset.readonly.parsed &&
            dataset.origin.parsed === "" &&
            // A snapshot doesn't have the files of datasets inside, and a copy of it would remove them.
            !hasInner(dataset),
        );
      const found = candidates.find(({ mountpoint }) =>
        folders.some((folder) => {
          const path = posix.normalize(folder);
          return path === mountpoint || path.startsWith(`${mountpoint}/`);
        }),
      );
      if (!found || !(await isMounted(found.mountpoint))) return;
      const { id, mountpoint, guid } = found;
      return { id, path: mountpoint, stamp: guid.rawvalue };
    },

    async measureData(data) {
      await reachable();
      checkId(data);
      const dataset = await look(data.id);
      if (dataset?.guid.rawvalue !== data.stamp) return;
      checkSame(dataset, data);
      await checkMounted(data);
      return {
        usedBytes: dataset.referenced.parsed,
        freeBytes: dataset.available.parsed,
      };
    },

    async deleteData(data, mark) {
      checkMark(mark);
      checkId(data);
      function checkOurs(dataset: Dataset) {
        checkSame(dataset, data);
        if (hasMarks(dataset, mark)) return;
        throw new Problem(
          `The data at ${data.id} on ${machine} isn't what SnakeDen made for this app, so it wasn't deleted. Remove it on the TrueNAS page if you don't need it.`,
          409,
        );
      }
      const tree = await readTree();
      const dataset = findIn(tree, data.id);
      if (!dataset) return;
      checkOurs(dataset);
      const undo = findIn(tree, data.id + undoSuffix);
      if (undo && isUndo(undo, data)) await closeUndo(data);

      await destroy(data.id, async () => {
        await checkMounted(data);
        const copies = await readCopies();
        return {
          withSnapshots: true,
          check: (now, whole) => {
            checkOurs(now);
            const places = appFoldersIn(whole, copies);
            if (!places.some((folder) => folder.id === data.id)) return;
            throw new Problem(
              `${data.id} on ${machine} is the folder for the data of all apps, so it wasn't deleted.`,
              409,
            );
          },
        };
      });
    },

    async takeSnapshot(data, name) {
      const id = snapshotId(data, name);
      if (!(await lookAtData(data))) throw gone(data);
      const existing = await findSnapshot(id, data);
      if (existing === "foreign") throw foreignSnapshot(id);
      if (existing) return;
      await change(
        "pool.snapshot.create",
        [
          {
            dataset: data.id,
            name,
            recursive: false,
            properties: { [takenFrom]: data.stamp },
          },
        ],
        async () => (await findSnapshot(id, data)) === "ours",
      );
    },

    async hasSnapshot(data, name) {
      const id = snapshotId(data, name);
      await reachable();
      if (!(await lookAtData(data))) return false;
      return (await findSnapshot(id, data)) === "ours";
    },

    async openSnapshot(data, name) {
      const from = snapshotId(data, name);
      const id = data.id + undoSuffix;
      const dataset = await lookAtData(data);
      if (!dataset) throw gone(data);
      const snapshot = await findSnapshot(from, data);
      if (snapshot === "foreign") throw foreignSnapshot(from);
      if (!snapshot) {
        throw new Problem(
          `${machine} doesn't have this older copy of the data of ${appName(data.id)} anymore.`,
          404,
        );
      }
      if (hasInner(dataset)) {
        throw new Problem(
          `The data of ${appName(data.id)} contains other datasets by now, which the copy doesn't have. SnakeDen can't put it back. Do it on the TrueNAS page.`,
          409,
        );
      }

      /** The folder with exactly these files, or undefined. */
      async function opened(): Promise<string | undefined> {
        const clone = await look(id);
        if (!clone || !isUndo(clone, data) || clone.origin.parsed !== from) {
          return;
        }
        if (clone.locked || !hasFolder(clone)) return;
        return (await isMounted(clone.mountpoint))
          ? clone.mountpoint
          : undefined;
      }

      const before = await opened();
      if (before) return before;
      // Shows other files or isn't ours. This refuses in the second case.
      await closeUndo(data);

      // A clone takes its properties from the folder that it is in, not from the original. With
      // another kind of ACL, the permissions of the files would look different.
      const kept: Record<string, string> = {};
      for (const key of ["acltype", "aclmode", "aclinherit"] as const) {
        const value = dataset[key]?.rawvalue;
        if (value) kept[key] = value;
      }
      try {
        await change(
          "pool.snapshot.clone",
          [
            {
              snapshot: from,
              dataset_dst: id,
              dataset_properties: {
                readonly: "on",
                ...kept,
                [ownId]: id,
                [undoOf]: from,
              },
            },
          ],
          async () => (await opened()) !== undefined,
        );
        const folder = await opened();
        // The data can have been replaced in the meantime.
        if (folder && (await lookAtData(data))) return folder;
        throw new Problem(
          `${machine} couldn't show the files of the copy. Try again.`,
        );
      } catch (error) {
        // `clone` can fail after it has made the dataset. The first problem is the one to tell.
        const left = await look(id).catch(() => undefined);
        if (left && isUndo(left, data)) await closeUndo(data).catch(() => {});
        throw error;
      }
    },

    async closeSnapshot(data, name) {
      snapshotId(data, name);
      await lookAtData(data);
      await closeUndo(data);
    },

    async deleteSnapshot(data, name) {
      const id = snapshotId(data, name);
      if (!(await lookAtData(data))) return;
      const undo = await look(data.id + undoSuffix);
      if (undo?.origin.parsed === id) await closeUndo(data);

      const dataset = await lookAtData(data);
      const snapshot = await findSnapshot(id, data);
      if (!dataset || !snapshot) return;
      if (snapshot === "foreign") throw foreignSnapshot(id);
      checkNoClones(dataset, await readTree(), name);
      await change(
        "pool.snapshot.delete",
        [id, { defer: false, recursive: false }],
        async () => (await findSnapshot(id, data)) === undefined,
      );
    },
  };

  /** Refuses names that the den doesn't give, so that no other snapshot can be changed by mistake. */
  function snapshotId(data: AppData, name: string): string {
    checkId(data);
    if (!/^snakeden-[a-z0-9][a-z0-9_.-]{0,99}$/i.test(name)) {
      throw new Problem(
        `${JSON.stringify(name)} isn't a copy that SnakeDen made.`,
        409,
      );
    }
    return `${data.id}@${name}`;
  }
}

/** An empty mark would fit data that has none. */
function checkMark(mark: string) {
  if (!mark) throw new Error("The mark of app data can't be empty.");
}

function hasMarks(dataset: Dataset, mark: string): boolean {
  return (
    dataset.user_properties[ownId]?.value === dataset.id &&
    dataset.user_properties[ownMark]?.value === mark
  );
}

/** Whether the den made this to show a snapshot of `data`. */
function isUndo(dataset: Dataset, data: AppData): boolean {
  return (
    dataset.id === data.id + undoSuffix &&
    // Someone who made it writable may have saved something in it.
    dataset.readonly.parsed &&
    dataset.origin.parsed.startsWith(`${data.id}@`) &&
    dataset.user_properties[ownId]?.value === dataset.id &&
    dataset.user_properties[undoOf] !== undefined
  );
}

function hasFolder(
  dataset: Dataset,
): dataset is Dataset & { mountpoint: string } {
  return dataset.mountpoint?.startsWith("/mnt/") === true;
}

/** TrueNAS hides some datasets of its own, but not their size. */
function hasInner(dataset: Dataset): boolean {
  return dataset.children.length > 0 || dataset.usedbychildren.parsed > 0;
}

function all(tree: Dataset[]): Dataset[] {
  return tree.flatMap((dataset) => [dataset, ...all(dataset.children)]);
}
