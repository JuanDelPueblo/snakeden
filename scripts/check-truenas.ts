// Connects to a real TrueNAS, shows what the driver understands, and saves the
// replies as test data with everything private replaced. It only reads.
//
//   TRUENAS_KEY=... bun scripts/check-truenas.ts https://nas.example.com
import { parseArgs } from "node:util";
import type { DriverUpdate } from "../src/core/drivers.ts";
import { createData } from "../src/drivers/truenas/data.ts";
import { openTestDatabase } from "../src/core/test-database.ts";
import { createReader, statistics } from "../src/drivers/truenas/reader.ts";
import {
  type Call,
  connect,
  login,
  type Rpc,
} from "../src/drivers/truenas/rpc.ts";
import { socketUrl } from "../src/drivers/truenas/socket.ts";

const readingMethods = new Set([
  "alert.list",
  "alert.list_categories",
  "cloud_backup.query",
  "cloudsync.query",
  "disk.query",
  "disk.temperatures",
  "filesystem.stat",
  "pool.dataset.query",
  "pool.query",
  "pool.snapshottask.query",
  "replication.query",
  "system.info",
  "vm.device.query",
  "vm.query",
]);

export type Reply = { method: string; params: unknown[]; result: unknown };

/** Passes reading methods on and keeps their replies. Refuses everything else. */
export function recordReads(call: Call, replies: Reply[]): Call {
  return async <Result>(method: string, params: unknown[] = []) => {
    if (!readingMethods.has(method)) {
      throw new Error(`${method} is not a reading method.`);
    }
    const result = await call<Result>(method, params);
    // A copy, so that nothing can change it before it is saved.
    replies.push({ method, params, result: structuredClone(result) });
    return result;
  };
}

/** Text under these keys comes from a fixed list in TrueNAS, or is a schedule or a product name. */
const harmlessKeys = new Set(
  "type status state function level klass dtype status_code transport direction source minute hour dom month dow begin end model version".split(
    " ",
  ),
);
/** Sentences in which a name can hide anywhere. */
const sentenceKeys = new Set(
  "text formatted error reason description".split(" "),
);
/** Folder names that the driver looks for, so test data needs them. */
const harmlessNames =
  /^(|dev|zvol|mnt|apps?|app-?data|docker|compose|containers?|services|stacks?|homes?|users|backups?|media|movies|tv|music|photos|videos|downloads|documents|files|shares?|sd[a-z]{1,2}|nvme\d+n\d+)$/i;

/**
 * Replaces every text that is not known to be harmless. The same text always gets the same
 * replacement, so names still match across replies.
 */
export function createRedactor(): (value: unknown) => unknown {
  const names = new Map<string, string>();
  function rename(text: string): string {
    if (harmlessNames.test(text)) return text;
    const known = names.get(text);
    if (known) return known;
    const name = `name-${names.size + 1}`;
    names.set(text, name);
    return name;
  }

  function redact(value: unknown, key = ""): unknown {
    if (Array.isArray(value)) return value.map((entry) => redact(entry, key));
    if (value !== null && typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value).map(([name, entry]) => [
          /^[$\w]+$/.test(name) ? name : rename(name),
          redact(entry, name),
        ]),
      );
    }
    if (typeof value !== "string" || harmlessKeys.has(key)) return value;
    if (key === "timezone") return "Etc/UTC";
    if (["rawvalue", "value"].includes(key) && /^[\d.]+( \w+)?$/.test(value)) {
      return value;
    }
    // Keeps the shape and the HTML tags, because those are what the driver has to cope with.
    if (sentenceKeys.has(key)) {
      return value.replace(/<\/?[a-z]+>|[\p{L}\p{N}]/giu, (found) =>
        found.startsWith("<") ? found : "x",
      );
    }
    return value.split("/").map(rename).join("/");
  }
  return (value) => redact(value);
}

export function describe(seen: DriverUpdate): string {
  const size = (bytes: number) => `${(bytes / 1e9).toFixed(1)} GB`;
  const lines: string[] = [];
  for (const machine of seen.machines ?? []) {
    lines.push(`Started: ${machine.startedAt}`);
    if (machine.memory) {
      const { usedBytes, totalBytes } = machine.memory;
      lines.push(
        `Processor: ${Math.round((machine.cpuUse ?? 0) * 100)}%`,
        `Memory: ${size(usedBytes)} of ${size(totalBytes)}`,
      );
    }
  }
  for (const pool of seen.pools ?? []) {
    const { usedBytes, totalBytes } = pool.usage;
    lines.push(
      "",
      `Pool ${pool.name}: ${pool.condition}, ${size(usedBytes)} of ${size(totalBytes)}`,
      `  Survives ${pool.toleratesFailures} failed disks. Last check: ${pool.checkedAt ?? "unknown"}`,
      ...(pool.problem ? [`  ${pool.problem}`] : []),
      ...pool.disks.map(
        (disk) =>
          `  Disk ${disk.name}: ${disk.model}, ${size(disk.sizeBytes)}, ${disk.kind}, ${disk.condition}, ${disk.temperatureC ?? "?"} °C`,
      ),
      ...pool.contents.map(
        (entry) =>
          `  ${size(entry.bytes).padStart(10)}  ${entry.label}${entry.appId ? " (app)" : ""}`,
      ),
    );
  }
  lines.push("", `Virtual machines: ${seen.vms?.length ?? "not read"}`);
  for (const vm of seen.vms ?? []) {
    lines.push(
      `  ${vm.name}: ${vm.state}, ${vm.cpus} processors, ${size(vm.memoryBytes)}`,
    );
  }
  lines.push("", `Alerts: ${seen.alerts?.length ?? "not read"}`);
  for (const alert of seen.alerts ?? []) {
    lines.push(`  ${alert.level}: ${alert.title}. ${alert.text ?? ""}`);
  }
  return lines.join("\n");
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      username: { type: "string", default: "snakeden" },
      "certificate-sha256": { type: "string" },
      save: { type: "string", default: "truenas-replies.json" },
    },
  });
  const [url] = positionals;
  const key = process.env.TRUENAS_KEY;
  if (!url || !key) {
    throw new Error(
      "Usage: TRUENAS_KEY=... bun scripts/check-truenas.ts https://nas.example.com [--username snakeden] [--certificate-sha256 AA:BB:...] [--save truenas-replies.json]",
    );
  }

  const machine = { id: "truenas", name: "TrueNAS" };
  const target = {
    name: machine.name,
    url: socketUrl(url),
    certificateSha256: values["certificate-sha256"],
  };
  const connection = await connect(target, new AbortController().signal);
  try {
    await login(connection.call, machine.name, values.username, key);

    const seen: DriverUpdate = {};
    const replies: Reply[] = [];
    const reader = createReader(
      "truenas:truenas",
      machine,
      values.username,
      openTestDatabase(),
      (update) => void Object.assign(seen, update),
    );
    const live = Promise.withResolvers<unknown>();
    await connection.subscribe(statistics, live.resolve);
    const call = recordReads(connection.call, replies);
    await reader.readAll(call);
    const rpc: Rpc = {
      ...connection,
      // The reply about the user isn't saved.
      call: (method, params) =>
        method === "auth.me"
          ? connection.call(method, params)
          : call(method, params),
    };
    const places = await createData({
      link: { current: () => rpc, wait: () => Promise.resolve(rpc) },
      machine: machine.name,
      username: values.username,
      renewLogin: () => Promise.resolve(),
      pace: { lookEveryMs: 1000, reconnectMs: 0, startMs: 0, answerMs: 60_000 },
    })
      .dataPlaces()
      .then(
        (found) => found.map(({ path }) => path).join(", ") || "nowhere",
        (error: Error) => `nowhere. ${error.message}`,
      );
    const patience = setTimeout(live.resolve, 20_000);
    const fields = await live.promise;
    clearTimeout(patience);
    if (fields) reader.readStatistics(fields);
    console.log(describe(seen));
    console.log(`\nThe data of new apps can go to: ${places}`);

    const redact = createRedactor();
    const { cpu, memory } = (fields ?? {}) as Record<string, unknown>;
    const saved = {
      statistics: { cpu, memory },
      // The titles are fixed texts from TrueNAS, and long.
      replies: replies
        .filter(({ method }) => method !== "alert.list_categories")
        .map((reply) => ({ ...reply, result: redact(reply.result) })),
    };
    await Bun.write(values.save, `${JSON.stringify(saved, null, 2)}\n`);
    console.log(
      `\nSaved the replies to ${values.save}. Look through the file before you share it.`,
    );
  } finally {
    connection.close();
  }
}

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
