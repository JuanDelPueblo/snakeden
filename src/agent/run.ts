import { type ChildProcessByStdio, spawn } from "node:child_process";
import { constants } from "node:os";
import type { Readable, Writable } from "node:stream";

/**
 * Runs a program without a shell and gives back what it said, whatever its exit code. Throws only when it
 * couldn't start (the error then has the code "ENOENT" when it isn't installed), took too long, was ended
 * early, or is still stuck from an earlier time.
 */
export type Run = (
  command: string[],
  options?: {
    /** One minute, unless something else is said. */
    timeoutMs?: number;
    environment?: Record<string, string>;
    /** Gets each line of both outputs, as soon as it's complete. */
    onLine?: (line: string) => void;
    /** What it reads. For passwords, because everybody on the machine can see the words of a command. */
    input?: string;
    /** What it asks, for example one disk. Unless something else is said, the whole command. */
    about?: string;
    /** Ends it early. It then throws, like one that took too long. */
    signal?: AbortSignal;
  },
) => Promise<{ code: number; out: string; error: string }>;

/** What is kept of each output, in characters. The rest is read and dropped. */
const longestOutput = 8 * 1024 * 1024;
const longestLine = 1024 * 1024;
/** What a program gets to end by itself, and what its children get to let go of the output. */
const graceMs = 3_000;

export const run = createRun();

export function createRun(grace = graceMs): Run {
  /**
   * What programs were asked that not even SIGKILL could end, because Linux waits for broken hardware in
   * their name. Another one would only get stuck next to them, until no program can start at all.
   */
  const stuck = new Set<string>();
  return (command, options = {}) => runOnce(command, options, grace, stuck);
}

const runOnce = (
  command: string[],
  options: NonNullable<Parameters<Run>[1]>,
  grace: number,
  stuck: Set<string>,
): ReturnType<Run> =>
  new Promise((resolve, reject) => {
    const { timeoutMs = 60_000, environment, onLine } = options;
    const { input, signal } = options;
    const [program = "", ...rest] = command;
    const about = options.about ?? command.join("\0");
    if (signal?.aborted) throw new Error(`${program} was stopped.`);
    if (stuck.has(about)) {
      throw new Error(`An earlier ${program} is still stuck.`);
    }
    const child = spawn(program, rest, {
      env: { ...process.env, LC_ALL: "C", ...environment },
      stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      // In a group of its own, so that its children can be ended with it.
      detached: true,
    }) as ChildProcessByStdio<Writable | null, Readable, Readable>;
    // A program that ends before it has read everything says why with its exit code.
    child.stdin?.on("error", () => {});
    child.stdin?.end(input);
    const out = collect(child.stdout, onLine);
    const error = collect(child.stderr, onLine);
    const timers: Timer[] = [];
    let late: string | undefined;

    function end(signal: "SIGTERM" | "SIGKILL") {
      try {
        if (child.pid) process.kill(-child.pid, signal);
      } catch {
        // It has just ended.
      }
    }
    function settle(code: number | null, signal: NodeJS.Signals | null) {
      for (const timer of timers) clearTimeout(timer);
      options.signal?.removeEventListener("abort", stop);
      child.stdout.destroy();
      child.stderr.destroy();
      if (late) {
        reject(new Error(late));
        return;
      }
      resolve({
        code: code ?? 128 + (signal ? constants.signals[signal] : 0),
        out: out(),
        error: error(),
      });
    }

    function giveUp(why: string) {
      if (late) return;
      late = why;
      end("SIGTERM");
      timers.push(
        setTimeout(() => {
          end("SIGKILL");
          // Most end in this moment. Nobody waits for the others.
          stuck.add(about);
          child.unref();
          settle(null, null);
        }, grace),
      );
    }
    const stop = () => giveUp(`${program} was stopped.`);
    signal?.addEventListener("abort", stop, { once: true });
    timers.push(
      setTimeout(
        () =>
          giveUp(`${program} took longer than ${timeoutMs / 1000} seconds.`),
        timeoutMs,
      ),
    );
    child.once("error", (problem) => {
      for (const timer of timers) clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
      reject(problem);
    });
    child.once("close", settle);
    // A service that the program has started can keep the output open for good.
    child.once("exit", (code, signal) => {
      stuck.delete(about);
      timers.push(setTimeout(() => settle(code, signal), grace));
    });
  });

function collect(
  stream: NodeJS.ReadableStream,
  onLine: ((line: string) => void) | undefined,
): () => string {
  const kept: string[] = [];
  let length = 0;
  let line = "";
  stream.setEncoding("utf8");
  stream.on("data", (part: string) => {
    if (length < longestOutput)
      kept.push(part.slice(0, longestOutput - length));
    length += part.length;
    if (!onLine) return;
    const lines = (line + part).split(/\r\n|\r|\n/);
    line = lines.pop()!.slice(0, longestLine);
    for (const one of lines) if (one) onLine(one);
  });
  stream.on("end", () => {
    if (onLine && line) onLine(line);
  });
  return () => kept.join("");
}
