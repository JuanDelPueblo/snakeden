import { readdirSync, readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import type { ComposeOptions } from "./compose.ts";
import type { ExecOptions } from "./types.ts";

/** In the environment of every program that such a command starts. */
const name = "SNAKEDEN_RUN";
/**
 * The shell around the command has something left to do afterwards, so it doesn't make way for it. Then it
 * keeps its environment, by which it's found, whatever the command does with its own.
 */
const around = 'sh -c "$1"; exit "$?"';

/** The program `docker exec`. */
export class Exec {
  private readonly options: Omit<ComposeOptions, "emptyFolder">;

  constructor(
    options: Omit<ComposeOptions, "emptyFolder">,
    /** Only tests change it. */
    private readonly kill = (id: number, signal: NodeJS.Signals): void => {
      process.kill(id, signal);
    },
  ) {
    this.options = options;
  }

  async run(
    container: string,
    options: ExecOptions,
  ): Promise<number | undefined> {
    const { command, user, id, onLine, timeoutMs } = options;
    const { run, socket, path, mark, home } = this.options;
    const { code } = await run(
      [
        ...["env", "--ignore-environment", `PATH=${path}`, `HOME=${home}`],
        ...["LC_ALL=C", `DOCKER_HOST=unix://${socket}`, mark],
        ...["docker", "exec", "--env", `${name}=${id}`],
        ...(user ? ["--user", user] : []),
        ...[container, "sh", "-c", around, "sh", command],
      ],
      { onLine, timeoutMs },
    );
    // Only the client has ended then, for example because Docker was restarted, and its code says nothing.
    return this.isGoing(id) ? undefined : code;
  }

  /** Whether the shell around a command is there. It stays exactly as long as the command. */
  private isGoing(id: string): boolean {
    const mark = markOf(id);
    return readProcesses()
      .keys()
      .some(
        (one) =>
          read(`/proc/${one}/environ`)?.includes(mark) &&
          read(`/proc/${one}/cmdline`)?.toString().split("\0")[2] === around,
      );
  }

  /**
   * Ends a run with all that it has started. Docker only lets go of a command and never ends it, so this
   * looks for it among the processes of the machine. False when one of them waits in Linux itself, such as
   * for a network folder that is gone. Not even SIGKILL ends that one before the wait is over.
   */
  async end(id: string, graceMs = 10_000): Promise<boolean> {
    if (!/^[\w-]{8,}$/.test(id))
      throw new Error(`${id} isn't the id of a run.`);
    const mark = markOf(id);
    /**
     * All that were ever found, with their start. When their parents end, nothing else leads to some of
     * them any more. The start tells a process from a later one that got its number.
     */
    const known = new Map<number, string>();
    /** Those that one of them has begun. Linux gives no process such a number while anybody is in there. */
    const sessions = new Set<number>();
    const begun = Date.now();
    for (;;) {
      const now = readProcesses();
      for (const [one, start] of known) {
        if (now.get(one)?.start !== start) known.delete(one);
      }
      const lasting = new Set(now.values().map(({ session }) => session));
      for (const one of sessions) if (!lasting.has(one)) sessions.delete(one);
      const added = findNew(now, known, sessions, mark);
      for (const one of added) known.set(one, now.get(one)!.start);
      if (known.size === 0) return true;
      const age = Date.now() - begun;
      if (age > 2 * graceMs) {
        const left = [...known.keys()].join(", ");
        console.error(`These processes of the run ${id} don't end: ${left}`);
        return false;
      }
      const isLate = age > graceMs;
      // Each one is asked once, because some take a second signal for impatience.
      for (const one of isLate ? [...known.keys()] : added) {
        this.signal(one, known.get(one)!, isLate ? "SIGKILL" : "SIGTERM");
      }
      await sleep(50);
    }
  }

  private signal(id: number, start: string, signal: NodeJS.Signals): void {
    // Root may end anything, so this looks again who has the number now.
    if (readProcess(id)?.start !== start) return;
    try {
      this.kill(id, signal);
    } catch {
      // It has just ended.
    }
  }
}

const markOf = (id: string) => Buffer.from(`${name}=${id}\0`);

type Process = { start: string; parent: number; session: number };

/** Undefined for one that has ended and waits for its parent, because no signal can do more. */
function readProcess(id: number): Process | undefined {
  const stat = read(`/proc/${id}/stat`)?.toString();
  if (!stat) return undefined;
  // The name of the program is in brackets, and can have spaces and brackets itself.
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  const [state = "Z", parent, , session] = fields;
  const start = fields[19];
  if (/[ZX]/.test(state) || !start) return undefined;
  return { start, parent: Number(parent), session: Number(session) };
}

function readProcesses(): Map<number, Process> {
  const found = new Map<number, Process>();
  for (const entry of readdirSync("/proc")) {
    const id = Number(entry);
    // Neither the first one of the machine nor this one can belong to a run.
    if (!Number.isInteger(id) || id < 2 || id === process.pid) continue;
    const one = readProcess(id);
    if (one) found.set(id, one);
  }
  return found;
}

/** Those that carry the mark, and all that come from them or from one that is known. */
function findNew(
  processes: Map<number, Process>,
  known: ReadonlyMap<number, string>,
  sessions: Set<number>,
  mark: Buffer,
): number[] {
  const own = new Set(known.keys());
  for (const id of processes.keys()) {
    if (read(`/proc/${id}/environ`)?.includes(mark)) own.add(id);
  }
  for (let before = -1; before !== own.size;) {
    before = own.size;
    for (const [id, { parent, session }] of processes) {
      // Only a session that one of these has begun. Another one can be that of Docker itself.
      if (own.has(session)) sessions.add(session);
      if (own.has(parent) || sessions.has(session)) own.add(id);
    }
  }
  return [...own].filter((id) => !known.has(id));
}

function read(path: string): Buffer | undefined {
  try {
    return readFileSync(path);
  } catch {
    // It has just ended.
    return undefined;
  }
}
