import {
  existsSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import type { Docker } from "../docker/types.ts";
import { writeSafely } from "../store.ts";
import type { Layout } from "./layout.ts";
import type { AppLogLine, LogOptions } from "./types.ts";

const keptLines = 1_000;
const longestLine = 16 * 1024;
const longestLog = 2 * 1024 * 1024;

/** The last lines of something that may talk for hours. */
export class LastLines {
  readonly kept: AppLogLine[] = [];
  private readonly service: string;
  private length = 0;

  constructor(service: string) {
    this.service = service;
  }

  readonly add = (line: string): void => {
    const text = line.slice(0, longestLine);
    const at = new Date().toISOString();
    this.kept.push({ at, service: this.service, stream: "stdout", text });
    this.length += text.length;
    while (this.length > longestLog / 2 || this.kept.length > 2_000) {
      this.length -= this.kept.shift()!.text.length;
    }
  };
}

/**
 * What containers said before they were removed. "last" is from the last time that the app was stopped,
 * "failed" from the last version that was taken back, and "job-…" from the last run of an automation.
 */
export class KeptLogs {
  private readonly layout: Layout;

  constructor(layout: Layout) {
    this.layout = layout;
  }

  save(app: string, name: string, lines: AppLogLine[]): void {
    const kept: string[] = [];
    let length = 0;
    // The end says the most.
    for (const line of lines.toReversed()) {
      const json = `${JSON.stringify(line)}\n`;
      length += json.length;
      if (length > longestLog) break;
      kept.push(json);
    }
    writeSafely(this.path(app, name), kept.reverse().join(""));
  }

  /** Never fails, because no log is worth more than the change that needs the containers gone. */
  async saveFrom(docker: Docker, app: string, name: string): Promise<void> {
    try {
      const lines = await readContainers(docker, app, { lines: keptLines });
      if (lines.length > 0) this.save(app, name, lines);
    } catch (error) {
      console.error(`Couldn't keep the logs of ${app}:`, error);
    }
  }

  /** Leaves only those of these automations. `renamed` has the names from before of some. */
  keepJobs(app: string, jobs: string[], renamed: Map<string, string>): void {
    const folder = this.layout.app(app).logs;
    if (!existsSync(folder)) return;
    for (const [from, to] of renamed) {
      const path = this.path(app, `job-${from}`);
      if (existsSync(path)) renameSync(path, this.path(app, `job-${to}`));
    }
    const kept = new Set(jobs.map((job) => `job-${job}.jsonl`));
    for (const file of readdirSync(folder)) {
      if (!file.startsWith("job-") || kept.has(file)) continue;
      rmSync(join(folder, file), { force: true });
    }
  }

  read(app: string, name: string): AppLogLine[] {
    const path = this.path(app, name);
    if (!existsSync(path)) return [];
    return readFileSync(path, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as AppLogLine);
  }

  private path(app: string, name: string): string {
    return join(this.layout.app(app).logs, `${name}.jsonl`);
  }
}

export async function readLogs(
  docker: Docker,
  kept: KeptLogs,
  app: string,
  { service, lines = 200, since, of }: LogOptions,
): Promise<AppLogLine[]> {
  const count = Math.min(Math.max(1, Math.trunc(lines)), 5_000);
  if (!of) {
    const options = { lines: count, ...(since && { since }), service };
    const found = await readContainers(docker, app, options);
    if (found.length > 0) return found;
  }
  // A service of an app has a name without a slash, because Compose wouldn't take it otherwise.
  const name =
    of === undefined || of === "failed"
      ? (of ?? "last")
      : `job-${of.job.replace(/[^\w.-]/g, "")}`;
  return kept
    .read(app, name)
    .filter((line) => !service || line.service === service)
    .filter(({ at }) => !since || !at || at >= since)
    .slice(-count);
}

async function readContainers(
  docker: Docker,
  app: string,
  options: { lines: number; since?: string; service?: string },
): Promise<AppLogLine[]> {
  const containers = (await docker.containers(app)).filter(
    ({ service }) => !options.service || service === options.service,
  );
  const all = await Promise.all(
    // Some containers keep no log, because their Compose file says so.
    containers.map((one) => docker.logs(one, options).catch(() => [])),
  );
  return all.flat().sort((a, b) => (a.at ?? "").localeCompare(b.at ?? ""));
}
