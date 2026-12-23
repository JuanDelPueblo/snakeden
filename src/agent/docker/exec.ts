import { readdirSync, readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import type { ComposeOptions } from "./compose.ts";
import type { ExecOptions } from "./types.ts";

/** In the environment of every program that such a command starts. */
const name = "SNAKEDEN_JOB";
/**
 * The shell around the command has something left to do afterwards, so it doesn't make way for it. Then it
 * keeps its environment, by which it's found, whatever the command does with its own.
 */
const around = 'sh -c "$1"; exit "$?"';

/** The program `docker exec`. */
export class Exec {
  private readonly options: Omit<ComposeOptions, "emptyFolder">;

  constructor(options: Omit<ComposeOptions, "emptyFolder">) {
    this.options = options;
  }

  async run(container: string, options: ExecOptions): Promise<number> {
    const { command, user, project, onLine, timeoutMs } = options;
    const { run, socket, path, mark, home } = this.options;
    const { code } = await run(
      [
        ...["env", "--ignore-environment", `PATH=${path}`, `HOME=${home}`],
        ...["LC_ALL=C", `DOCKER_HOST=unix://${socket}`, mark],
        ...["docker", "exec", "--env", `${name}=${project}`],
        ...(user ? ["--user", user] : []),
        ...[container, "sh", "-c", around, "sh", command],
      ],
      { onLine, timeoutMs },
    );
    return code;
  }

  /**
   * Docker only lets go of such a command and never ends it, so this looks for it among the processes of
   * the machine.
   */
  async end(project: string, graceMs = 10_000): Promise<void> {
    const mark = Buffer.from(`${name}=${project}\0`);
    const start = Date.now();
    for (;;) {
      const found = findWithChildren(mark);
      if (found.length === 0) return;
      const age = Date.now() - start;
      if (age > 2 * graceMs) {
        throw new Error(`These processes don't end: ${found.join(", ")}`);
      }
      // Some of them only ask for time once, so the first signal isn't sent again and again.
      if (age > graceMs) kill(found, "SIGKILL");
      else if (age < 100) kill(found, "SIGTERM");
      await sleep(100);
    }
  }
}

function kill(processes: number[], signal: NodeJS.Signals): void {
  for (const one of processes) {
    try {
      process.kill(one, signal);
    } catch {
      // It has just ended.
    }
  }
}

function findWithChildren(mark: Buffer): number[] {
  const parents = new Map<number, number>();
  const found = new Set<number>();
  for (const entry of readdirSync("/proc")) {
    const id = Number(entry);
    if (!Number.isInteger(id) || id === process.pid) continue;
    try {
      const status = readFileSync(`/proc/${id}/status`, "utf8");
      // One that has ended waits for its parent, and no signal can do more.
      if (/^State:\s+[ZX]/m.test(status)) continue;
      parents.set(id, Number(/^PPid:\s+(\d+)/m.exec(status)?.[1]));
      if (readFileSync(`/proc/${id}/environ`).includes(mark)) found.add(id);
    } catch {
      // It has just ended.
    }
  }
  for (const id of parents.keys()) {
    for (let up = parents.get(id); up; up = parents.get(up)) {
      if (!found.has(up)) continue;
      found.add(id);
      break;
    }
  }
  return [...found];
}
