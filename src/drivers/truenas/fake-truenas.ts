import type { ServerWebSocket } from "bun";
import type { AlertReply } from "./alerts.ts";
import type { Certificate } from "./fake-certificates.ts";
import {
  checkRole,
  dataMethods,
  type DataState,
  type Extras,
  type FakeDataset,
} from "./fake-data.ts";
import { FakeError, FakeMistake } from "./fake-errors.ts";
import type { PoolReply, Vdev } from "../../zfs/pools.ts";
import type { VmReply } from "./vms.ts";

/**
 * A TrueNAS for tests. It speaks the protocol of middlewared/api/base/server/ws_handler/rpc.py at tag
 * TS-25.10.8. Each reply below names the source file that its shape comes from.
 */

export { FakeError };

type Row = Record<string, unknown>;
type Method = (...params: never[]) => unknown;
type Client = {
  authenticated: boolean;
  roles: string[];
  subscriptions: Set<string>;
};

const date = (iso: string) => ({ $date: Date.parse(iso) });

export type FakeTrueNas = ReturnType<typeof startFakeTrueNas>;

export function startFakeTrueNas(certificate: Certificate) {
  const clients = new Set<ServerWebSocket<Client>>();
  const calls: { method: string; params: unknown[] }[] = [];
  let connections = 0;

  const data: DataState = {
    datasets: [dataset("fast", { own: 0, available: 1000 })],
    copies: [],
    attachments: [],
    folders: [],
    busy: {},
    slowQueries: 0,
    roles: [
      "DATASET_WRITE",
      "DATASET_DELETE",
      "SNAPSHOT_WRITE",
      "SNAPSHOT_DELETE",
    ],
  };
  const state = Object.assign(data, {
    username: "snakeden",
    key: "1-correct-key",
    /** What `auth.login_ex` answers to the right key. */
    loginAnswer: "SUCCESS",
    pools: [pool("fast", [mirror("sda", "sdb")])],
    disks: ["sda", "sdb"].map(disk),
    vms: [vm(7, "debian")],
    vmDevices: [] as Row[],
    alerts: [] as AlertReply[],
    snapshots: [] as Row[],
    replications: [] as Row[],
    cloudBackups: [] as Row[],
    cloudSyncs: [] as Row[],
    jobs: [] as Row[],
    /** How long a guest takes to shut down. Infinity when it ignores the request. */
    shutdownMs: 0,
  });

  const methods: Record<string, Method> = {
    // plugins/auth.py, `login_ex`
    "auth.login_ex": (login: {
      mechanism: string;
      username: string;
      api_key: string;
    }) => {
      const right =
        login.mechanism === "API_KEY_PLAIN" &&
        login.username === state.username &&
        login.api_key === state.key;
      const response_type = right ? state.loginAnswer : "AUTH_ERR";
      return response_type === "SUCCESS"
        ? { response_type, user_info: null, authenticator: "LEVEL_1" }
        : { response_type };
    },
    // plugins/auth.py, `me`. The roles are those of the connection, so `answer` adds them.
    "auth.me": () => ({ pw_name: state.username }),
    // service/core_service.py
    "core.ping": () => "pong",
    "core.subscribe": () => crypto.randomUUID(),
    "core.get_jobs": () => state.jobs,
    // plugins/system/info.py
    "system.info": () => ({
      version: "25.10.8",
      hostname: "truenas",
      boottime: date("2026-05-01T06:00:00Z"),
      timezone: "Europe/Berlin",
      uptime_seconds: 1000.5,
      system_serial: "SERIAL-1",
    }),
    // plugins/pool_/pool.py, `pool_normalize_info`
    "pool.query": () => state.pools,
    // plugins/disk.py
    "disk.query": () => state.disks,
    // plugins/disk_/temperature.py
    "disk.temperatures": () =>
      Object.fromEntries(state.disks.map(({ name }) => [name, 34.6])),
    ...dataMethods(state),
    // plugins/vm/vms.py and plugins/vm/vm_devices.py
    "vm.query": () =>
      state.vms.map((entry) => ({
        ...entry,
        devices: [{ attributes: { dtype: "DISPLAY", password: "secret" } }],
      })),
    "vm.device.query": () => state.vmDevices,
    // plugins/vm/vm_lifecycle.py. `stop` is a job, so the answer is its number, and the job succeeds
    // even when the guest is still running after `shutdown_timeout`.
    "vm.stop": (id: number, options: { force_after_timeout: boolean }) => {
      const target = findVm(id);
      const job: Row = {
        id: state.jobs.length + 100,
        method: "vm.stop",
        arguments: [id, options],
        state: "RUNNING",
        error: null,
      };
      state.jobs.push(job);
      const patience = target.shutdown_timeout * 1000;
      setTimeout(
        () => {
          if (state.shutdownMs <= patience) target.status.state = "STOPPED";
          job.state = "SUCCESS";
        },
        Math.min(state.shutdownMs, patience),
      );
      return job.id;
    },
    "vm.start": (id: number) => {
      findVm(id).status.state = "RUNNING";
      return null;
    },
    "vm.resume": (id: number) => {
      findVm(id).status.state = "RUNNING";
      return null;
    },
    // plugins/alert.py
    "alert.list": () => state.alerts,
    "alert.list_categories": () => [
      {
        id: "STORAGE",
        title: "Storage",
        classes: [
          {
            id: "ZpoolCapacityWarning",
            title: "Pool Space Usage Is Above 90%",
            level: "WARNING",
          },
          {
            id: "ShareLocked",
            title: "Share Is Unavailable Because It Uses A Locked Dataset",
            level: "WARNING",
          },
        ],
      },
    ],
    // plugins/snapshot.py, replication.py, cloud_backup/crud.py and cloud_sync.py
    "pool.snapshottask.query": () => state.snapshots,
    "replication.query": () => state.replications,
    "cloud_backup.query": () => state.cloudBackups,
    "cloudsync.query": () => state.cloudSyncs,
  };

  function findVm(id: number): VmReply {
    const found = state.vms.find((entry) => entry.id === id);
    if (!found) throw new FakeError("ENOENT", `VirtualMachine ${id} not found`);
    return found;
  }

  async function answer(
    socket: ServerWebSocket<Client>,
    { id, method, params }: { id: number; method: string; params: unknown[] },
  ) {
    calls.push({ method, params });
    try {
      const open = ["auth.login_ex", "core.ping"].includes(method);
      if (!open && !socket.data.authenticated) {
        throw new FakeError("ENOTAUTHENTICATED", "Not authenticated");
      }
      const run = methods[method];
      if (!run) {
        const error = { code: -32601, message: "Method does not exist" };
        socket.send(JSON.stringify({ jsonrpc: "2.0", error, id }));
        return;
      }
      checkRole(socket.data.roles, method);
      let result = await run(...(params as never[]));
      if (method === "auth.me") {
        // Python's sets look like this (ejson.py in truenas/api_client).
        const roles = { $set: ["READONLY_ADMIN", ...socket.data.roles] };
        result = { ...(result as Row), privilege: { roles } };
      }
      if (method.endsWith(".query") || method === "core.get_jobs") {
        result = query(result as Row[], params);
      }
      if (method === "auth.login_ex") {
        const { response_type } = result as { response_type: string };
        if (response_type === "SUCCESS") {
          socket.data.authenticated = true;
          socket.data.roles = [...state.roles];
        }
      }
      if (method === "core.subscribe") {
        socket.data.subscriptions.add(String(params[0]));
      }
      socket.send(JSON.stringify({ jsonrpc: "2.0", result, id }));
    } catch (error) {
      const { errname, message: reason } = error as FakeError;
      const [code, message, data] =
        error instanceof FakeMistake
          ? [
              -32602,
              "Invalid params",
              { error: 22, errname: "EINVAL", reason, extra: error.extra },
            ]
          : [
              -32001,
              "Method call error",
              { error: 1, errname, reason, extra: null },
            ];
      socket.send(
        JSON.stringify({
          jsonrpc: "2.0",
          error: { code, message, data: { ...data, trace: null } },
          id,
        }),
      );
    }
  }

  const server = Bun.serve<Client>({
    port: 0,
    tls: { cert: certificate.cert, key: certificate.key },
    fetch(request, server) {
      if (new URL(request.url).pathname !== "/api/v25.10.0") {
        return new Response("Not found", { status: 404 });
      }
      connections++;
      const data: Client = {
        authenticated: false,
        roles: [],
        subscriptions: new Set(),
      };
      return server.upgrade(request, { data })
        ? undefined
        : new Response("Upgrade required", { status: 426 });
    },
    websocket: {
      open: (socket) => void clients.add(socket),
      close: (socket) => void clients.delete(socket),
      message: (socket, text) => answer(socket, JSON.parse(String(text))),
    },
  });

  return {
    url: `https://localhost:${server.port}`,
    port: server.port,
    state,
    methods,
    calls,
    /** How many there have been. */
    get connections() {
      return connections;
    },
    /** How many are open now. */
    get openConnections() {
      return clients.size;
    },
    callsTo: (method: string) =>
      calls.filter((call) => call.method === method).map((call) => call.params),
    /** `send_event` in rpc.py */
    emit(collection: string, fields: unknown) {
      const params = { msg: "changed", collection, id: 1, fields };
      for (const client of clients) {
        if (!client.data.subscriptions.has(collection)) continue;
        client.send(
          JSON.stringify({
            jsonrpc: "2.0",
            method: "collection_update",
            params,
          }),
        );
      }
    },
    /** What TrueNAS sends when the source of a subscription fails. */
    endSubscriptions(collection: string) {
      const message = {
        jsonrpc: "2.0",
        method: "notify_unsubscribed",
        params: { collection, error: null },
      };
      for (const client of clients) {
        if (client.data.subscriptions.delete(collection)) {
          client.send(JSON.stringify(message));
        }
      }
    },
    dropConnections() {
      for (const client of clients) client.terminate();
    },
    stop: () => server.stop(true),
  };
}

/** The filters "=" and "in" and `do_select`, from middlewared/utils/filter_list.py. */
function query(rows: Row[], params: unknown[]): Row[] {
  const [filters = [], options = {}] = params as [
    [string, string, unknown][]?,
    { select?: string[] }?,
  ];
  const matching = rows.filter((row) =>
    filters.every(([path, operator, wanted]) => {
      const value = pick(row, path.split("."));
      return operator === "in"
        ? (wanted as unknown[]).includes(value)
        : value === wanted;
    }),
  );
  const { select } = options;
  if (!select) return matching;
  return matching.map((row) => {
    const picked: Row = {};
    for (const path of select) {
      const keys = path.split(".");
      const value = pick(row, keys);
      if (value === undefined) continue;
      // A missing parent comes back as null under its own name.
      if (keys.length === 1 || row[keys[0] ?? ""] === null) {
        picked[keys[0] ?? ""] = value;
      } else {
        const parent = (picked[keys[0] ?? ""] ??= {}) as Row;
        parent[keys[1] ?? ""] = value;
      }
    }
    return picked;
  });
}

function pick(row: unknown, keys: string[]): unknown {
  let value = row;
  for (const key of keys) {
    if (value === null || typeof value !== "object") return value;
    value = (value as Row)[key];
  }
  return value;
}

const terabyte = 1e12;

/** `ZFSVdev.asdict` in py-libzfs, with `disk` and `unavail_disk` from plugins/pool_/topology.py. */
export function leaf(name: string, status = "ONLINE"): Vdev {
  const works = status === "ONLINE";
  return {
    guid: `guid-${name}`,
    type: "DISK",
    status,
    stats: { size: terabyte, read_errors: 0, write_errors: 0 },
    disk: works ? name : null,
    unavail_disk: works ? null : disk(name),
    children: [],
  };
}

export function group(type: string, children: Vdev[]): Vdev {
  const whole = children.every((child) => child.status === "ONLINE");
  const names = children.map((child) => child.guid).join("+");
  return {
    guid: `${type}-${names}`,
    type,
    status: whole ? "ONLINE" : "DEGRADED",
    children,
  };
}

export function mirror(...names: string[]): Vdev {
  return group(
    "MIRROR",
    names.map((name) => leaf(name)),
  );
}

export function pool(
  name: string,
  data: Vdev[],
  changes: Partial<PoolReply> = {},
): PoolReply {
  return {
    name,
    status: "ONLINE",
    healthy: true,
    status_code: "OK",
    // `ZPoolScrub.asdict` in py-libzfs
    scan: {
      function: "SCRUB",
      state: "FINISHED",
      end_time: date("2026-05-24T03:12:00Z"),
      percentage: 99.9,
    },
    topology: { data, log: [], cache: [], spare: [], special: [], dedup: [] },
    ...changes,
  };
}

/** api/v25_10_0/disk.py */
export function disk(name: string) {
  return {
    name,
    model: "Example Disk 1T",
    size: terabyte,
    type: "SSD",
    serial: `SERIAL-${name}`,
  };
}

/** Builds the numbers the way ZFS does: `used` is the sum of its four parts. */
export function dataset(
  id: string,
  {
    own = 0,
    snapshots = 0,
    reserved = 0,
    hidden = 0,
    reservation = null as number | null,
    available = 0,
    type = "FILESYSTEM",
    extras = undefined as Extras | undefined,
  } = {},
  children: FakeDataset[] = [],
): FakeDataset {
  const size = (parsed: number | null) => ({ parsed });
  const below = children.reduce(
    (sum, child) =>
      sum + Math.max(child.used.parsed ?? 0, child.reservation.parsed ?? 0),
    hidden,
  );
  return {
    id,
    type,
    used: size(own + snapshots + reserved + below),
    available: size(available),
    usedbydataset: size(own),
    usedbysnapshots: size(snapshots),
    usedbyrefreservation: size(reserved),
    usedbychildren: size(below),
    reservation: size(reservation),
    ...(extras && { extras }),
    children,
  };
}

/** api/v25_10_0/vm.py */
export function vm(id: number, name: string, state = "RUNNING"): VmReply {
  return {
    id,
    name,
    vcpus: 1,
    cores: 2,
    threads: 2,
    memory: 8192,
    autostart: true,
    shutdown_timeout: 90,
    status: { state },
  };
}

/** `AlertSerializer.serialize` in plugins/alert.py */
export function alert(
  klass: string,
  level: string,
  formatted: string,
  args: unknown = {},
): AlertReply {
  return {
    uuid: `uuid-${klass}`,
    klass,
    level,
    formatted,
    text: formatted,
    args,
    datetime: date("2026-05-30T10:00:00Z"),
    dismissed: false,
  };
}
