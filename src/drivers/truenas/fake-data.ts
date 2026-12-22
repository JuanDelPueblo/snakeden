import type { Dataset } from "../../zfs/contents.ts";
import { FakeError, FakeMistake } from "./fake-errors.ts";

/**
 * The datasets and snapshots of the TrueNAS for tests, with the rules and messages of middlewared at tag
 * TS-25.10.10. File names below are relative to middlewared/plugins.
 */

/** What a dataset has besides its sizes. Everything is optional, so that tests set only what matters. */
export type Extras = {
  /** The dataset's own ZFS properties. Children inherit them, clones of it don't. */
  properties?: Record<string, string>;
  guid?: string;
  /** The snapshot that it was cloned from. */
  origin?: string;
  locked?: boolean;
  /** Its folder is empty, because nothing is mounted there. */
  unmounted?: boolean;
};
export type FakeDataset = Omit<Dataset, "children"> & {
  extras?: Extras;
  children: FakeDataset[];
};

export type FakeSnapshot = {
  /** For example "fast/apps/jellyfin@monday". */
  id: string;
  properties?: Record<string, string>;
};

export type DataState = {
  datasets: FakeDataset[];
  /** Copies of the files at one moment. `snapshots` are the tasks that make them. */
  copies: FakeSnapshot[];
  /** Shares and tasks. TrueNAS deletes those of a dataset with it. */
  attachments: { type: string; path: string }[];
  /** Folders that aren't datasets. */
  folders: string[];
  /** How many times each of these datasets still refuses to be deleted, because something uses it. */
  busy: Record<string, number>;
  /** How many times something asked in a way that makes TrueNAS read every snapshot. */
  slowQueries: number;
  /** The user's roles besides those for reading. A login keeps those that it got. */
  roles: string[];
};

const rolesNeeded: Record<string, string[]> = {
  "pool.dataset.create": ["DATASET_WRITE"],
  "pool.dataset.delete": ["DATASET_DELETE"],
  "pool.snapshot.create": ["SNAPSHOT_WRITE"],
  "pool.snapshot.clone": ["SNAPSHOT_WRITE", "DATASET_WRITE"],
  "pool.snapshot.delete": ["SNAPSHOT_DELETE"],
};

/** `authorize_method_call` in main.py */
export function checkRole(roles: string[], method: string) {
  const needed = rolesNeeded[method];
  if (needed && ![...needed, "FULL_ADMIN"].some((one) => roles.includes(one))) {
    throw new FakeError("EACCES", "Not authorized");
  }
}

/** `INTERNAL_DATASETS` in pool_/dataset_query_utils.py */
const isInternal = (id: string) =>
  /\/(\.system|ix-applications|ix-apps|\.ix-virt)/.test(id);
const defaults: Record<string, string> = {
  acltype: "posix",
  aclmode: "discard",
  aclinherit: "passthrough",
  readonly: "off",
};
const size = (parsed: number) => ({ parsed });

type QueryOptions = {
  extra?: {
    flat?: boolean;
    properties?: string[];
    retrieve_user_props?: boolean;
  };
};

export function dataMethods(state: DataState) {
  let lastGuid = 9_000_000_000_000_000_000n;

  function all(datasets = state.datasets): FakeDataset[] {
    return datasets.flatMap((entry) => [entry, ...all(entry.children)]);
  }
  const find = (id: string) => all().find((entry) => entry.id === id);
  const parentOf = (id: string) => find(id.slice(0, id.lastIndexOf("/")));
  const pathOf = (id: string) => property(id, "mountpoint") ?? `/mnt/${id}`;

  /** The own value or the inherited one. The mountpoint is only the own one, which is enough here. */
  function property(id: string, name: string): string | undefined {
    const own = find(id)?.extras?.properties?.[name];
    if (own !== undefined || name === "mountpoint") return own;
    return id.includes("/")
      ? property(id.slice(0, id.lastIndexOf("/")), name)
      : defaults[name];
  }

  function userProperties(id: string): Record<string, string> {
    const inherited = id.includes("/")
      ? userProperties(id.slice(0, id.lastIndexOf("/")))
      : {};
    const own = Object.entries(find(id)?.extras?.properties ?? {});
    return {
      ...inherited,
      ...Object.fromEntries(own.filter(([key]) => key.includes(":"))),
    };
  }

  /** `build_info` in pool_/dataset_query_utils.py */
  function row(entry: FakeDataset, extra: QueryOptions["extra"]): object {
    entry.extras ??= {};
    entry.extras.guid ??= String(++lastGuid);
    const { guid } = entry.extras;
    const { id, extras, children, ...sizes } = entry;
    const text = (rawvalue: string, parsed: unknown = rawvalue) => ({
      parsed,
      rawvalue,
      value: rawvalue.toUpperCase(),
      source: "LOCAL",
      source_info: null,
    });
    const readonly = property(id, "readonly")!;
    const isFolder = entry.type === "FILESYSTEM";
    const known: Record<string, unknown> = {
      ...sizes,
      referenced: size(entry.usedbydataset.parsed ?? 0),
      guid: text(guid, Number(guid)),
      origin: text(extras.origin ?? ""),
      readonly: text(readonly, readonly === "on"),
      ...(isFolder && {
        acltype: text(property(id, "acltype")!),
        aclmode: text(property(id, "aclmode")!),
        aclinherit: text(property(id, "aclinherit")!),
      }),
    };
    const wanted = extra?.properties;
    const marks = Object.entries(userProperties(id)).map(
      ([key, value]) =>
        // The source is always this one, also when the value is inherited.
        [key, { ...text(value), value }] as const,
    );
    return {
      id,
      name: id,
      pool: id.split("/")[0],
      type: entry.type,
      mountpoint: isFolder ? pathOf(id) : null,
      ...Object.fromEntries(
        Object.entries(known).filter(([name]) =>
          wanted
            ? wanted.includes(name)
            : !["referenced", "guid", "aclinherit"].includes(name),
        ),
      ),
      ...((!wanted || wanted.includes("encryption")) && {
        encrypted: extras.locked === true,
        locked: extras.locked === true,
      }),
      ...(extra?.retrieve_user_props !== false && {
        user_properties: Object.fromEntries(marks),
      }),
      children: children
        .filter((child) => !isInternal(child.id))
        .map((child) => row(child, extra)),
    };
  }

  /** `get_instance` in service/crud_service.py */
  function getVisible(id: string): FakeDataset {
    const found = find(id);
    if (found && !isInternal(id)) return found;
    throw FakeMistake.notFound(`PoolDataset ${id} does not exist`);
  }

  function add(id: string, own: number, extras: Extras) {
    parentOf(id)!.children.push({
      id,
      type: "FILESYSTEM",
      used: size(own),
      available: size(parentOf(id)!.available.parsed ?? 0),
      usedbydataset: size(own),
      usedbychildren: size(0),
      usedbysnapshots: size(0),
      usedbyrefreservation: size(0),
      reservation: size(0),
      children: [],
      extras: { guid: String(++lastGuid), ...extras },
    });
    parentOf(id)!.usedbychildren.parsed! += 1;
  }

  const clonesOf = (snapshot: string) =>
    all().filter((entry) => entry.extras?.origin === snapshot);
  const below = (path: string, parent: string) =>
    path === parent || path.startsWith(`${parent}/`);
  const copiesOf = (id: string) =>
    state.copies.filter((copy) => copy.id.startsWith(`${id}@`));

  return {
    "pool.dataset.query": (_: unknown = [], options: QueryOptions = {}) => {
      const rows = state.datasets.map((entry) => row(entry, options.extra));
      if (options.extra?.flat === false) return rows;
      const flatten = (entries: object[]): object[] =>
        entries.flatMap((entry) => [
          entry,
          ...flatten((entry as { children: object[] }).children),
        ]);
      return flatten(rows);
    },

    // `do_create` and `__common_validation` in pool_/dataset.py
    "pool.dataset.create": (data: {
      name: string;
      user_properties?: { key: string; value: string }[];
    }) => {
      const { name, user_properties = [] } = data;
      const mistake = (field: string, message: string) =>
        new FakeMistake(`pool_dataset_create.${field}`, message);
      if (!name.includes("/")) {
        throw mistake("name", "You need a full name, e.g. pool/newdataset");
      }
      const parent = parentOf(name);
      const parentId = name.slice(0, name.lastIndexOf("/"));
      if (isInternal(name)) {
        throw mistake(
          "name",
          `'${name}' is using system internal managed dataset. Please specify a different parent.`,
        );
      }
      if (!parent) {
        const kind = parentId.includes("/") ? "Parent dataset" : "zpool";
        throw mistake("name", `${kind} (${parentId}) does not exist.`);
      }
      if (property(parentId, "readonly") === "on") {
        throw mistake(
          "readonly",
          `Turn off readonly mode on ${parentId} to create ${name.split("/")[0]}`,
        );
      }
      const path = `${pathOf(parentId)}/${name.slice(name.lastIndexOf("/") + 1)}`;
      if (find(name) || state.folders.includes(path)) {
        throw mistake("name", `Path ${path} already exists`);
      }
      if (parent.extras?.locked) {
        throw mistake(
          "name",
          `${parentId} must be unlocked to create ${name}.`,
        );
      }
      add(name, 0, {
        properties: Object.fromEntries(
          user_properties.map(({ key, value }) => [key, value]),
        ),
      });
      return row(find(name)!, undefined);
    },

    // `do_delete` in pool_/dataset.py, then `delete` in zfs_/dataset.py
    "pool.dataset.delete": (
      id: string,
      { recursive = false }: { recursive?: boolean } = {},
    ) => {
      if (!recursive && find(id)?.children.length) {
        throw new FakeError(
          "ENOTEMPTY",
          `Failed to delete dataset: cannot destroy '${id}': filesystem has children`,
        );
      }
      getVisible(id);
      // They are gone even when the rest fails.
      state.attachments = state.attachments.filter(
        ({ path }) => !below(path, pathOf(id)),
      );
      const refuse = (reason: string, errname = "EFAULT") =>
        new FakeError(
          errname,
          `Failed to delete dataset: cannot destroy '${id}': ${reason}`,
        );
      const doomed = all([find(id)!]);
      const copies = doomed.flatMap((entry) => copiesOf(entry.id));
      if (!recursive && copies.length > 0) {
        throw refuse(
          `filesystem has children\nuse '-r' to destroy the following datasets:\n${copies[0]!.id}`,
        );
      }
      const clone = copies
        .flatMap((copy) => clonesOf(copy.id))
        .find((entry) => !doomed.includes(entry));
      if (clone) {
        throw refuse(
          `filesystem has dependent clones\nuse '-R' to destroy the following datasets:\n${clone.id}`,
        );
      }
      if (state.busy[id]) {
        state.busy[id]--;
        throw refuse("dataset is busy", "EBUSY");
      }
      state.copies = state.copies.filter((copy) => !copies.includes(copy));
      const parent = parentOf(id)!;
      parent.children = parent.children.filter((entry) => entry.id !== id);
      parent.usedbychildren.parsed = parent.children.length;
      return true;
    },

    // pool_/dataset_attachments.py
    "pool.dataset.attachments": (id: string) => {
      getVisible(id);
      return state.attachments
        .filter(({ path }) => below(path, pathOf(id)))
        .map(({ type, path }) => ({
          type,
          service: null,
          attachments: [path],
        }));
    },

    // `query` in zfs_/snapshot.py
    "pool.snapshot.query": (
      filters: [string, string, unknown][] = [],
      options: { select?: string[] } = {},
    ) => {
      const [only] = filters;
      const exact = only?.[1] === "=" && filters.length === 1;
      const onlyNames = options.select?.join() === "name";
      const fast =
        exact &&
        (["id", "name"].includes(only[0]) ||
          (only[0] === "dataset" && onlyNames));
      if (!fast) state.slowQueries++;
      return state.copies.map(({ id, properties = {} }) => {
        const [dataset = "", name] = id.split("@");
        const all = { ...userProperties(dataset), ...properties };
        return {
          id,
          name: id,
          dataset,
          snapshot_name: name,
          pool: dataset.split("/")[0],
          type: "SNAPSHOT",
          createtxg: "1",
          properties: Object.fromEntries(
            Object.entries(all).map(([key, value]) => [
              key,
              {
                value,
                rawvalue: value,
                parsed: value,
                source: key in properties ? "LOCAL" : "INHERITED",
              },
            ]),
          ),
        };
      });
    },

    // `create` in zfs_/snapshot.py
    "pool.snapshot.create": ({
      dataset,
      name,
      properties = {},
    }: {
      dataset: string;
      name: string;
      properties?: Record<string, string>;
    }) => {
      const id = `${dataset}@${name}`;
      if (!find(dataset)) {
        throw new FakeError(
          "EFAULT",
          `Failed to snapshot ${id}: Dataset ${dataset} not found`,
        );
      }
      if (state.copies.some((copy) => copy.id === id)) {
        throw new FakeError(
          "EEXIST",
          `Failed to snapshot ${id}: cannot create snapshot '${id}': dataset already exists`,
        );
      }
      state.copies.push({ id, properties });
      return { id, name: id, dataset, snapshot_name: name };
    },

    // `delete` in zfs_/snapshot.py
    "pool.snapshot.delete": (id: string) => {
      if (!state.copies.some((copy) => copy.id === id)) {
        throw FakeMistake.notFound(`Snapshot ${id} not found`);
      }
      const clones = clonesOf(id).map((entry) => entry.id);
      if (clones.length > 0) {
        throw new FakeMistake(
          "options.defer",
          `Please set this attribute as '${id}' snapshot has dependent clones: ${clones.join(", ")}`,
        );
      }
      state.copies = state.copies.filter((copy) => copy.id !== id);
      return true;
    },

    // `clone` in zfs_/snapshot_actions.py. It checks nothing itself.
    "pool.snapshot.clone": ({
      snapshot,
      dataset_dst,
      dataset_properties = {},
    }: {
      snapshot: string;
      dataset_dst: string;
      dataset_properties?: Record<string, string>;
    }) => {
      const refuse = (reason: string) =>
        new FakeError("EFAULT", `Failed to clone snapshot: ${reason}`);
      if (!state.copies.some((copy) => copy.id === snapshot)) {
        throw refuse(`Snapshot ${snapshot} not found`);
      }
      if (find(dataset_dst)) {
        throw refuse(`cannot create '${dataset_dst}': dataset already exists`);
      }
      if (!parentOf(dataset_dst)) {
        throw refuse(`cannot create '${dataset_dst}': parent does not exist`);
      }
      add(dataset_dst, 0, {
        origin: snapshot,
        properties: dataset_properties,
      });
      return true;
    },

    // `stat` in filesystem.py
    "filesystem.stat": (path: string) => {
      const mounted = all().some(
        ({ id, type, extras }) =>
          type === "FILESYSTEM" &&
          pathOf(id) === path &&
          !extras?.unmounted &&
          !extras?.locked,
      );
      // An unmounted dataset leaves its empty folder behind.
      const empty = all().some(({ id }) => pathOf(id) === path);
      if (!mounted && !empty && !state.folders.includes(path)) {
        throw new FakeError("ENOENT", `Path ${path} not found`);
      }
      return {
        realpath: path,
        type: "DIRECTORY",
        mode: 0o40755,
        uid: 0,
        gid: 0,
        is_mountpoint: mounted,
      };
    },
  };
}
