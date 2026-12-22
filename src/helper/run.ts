import { spawn } from "node:child_process";
import { constants } from "node:os";

/**
 * Runs a program without a shell and gives back what it said, whatever its exit code. Throws only when it
 * couldn't start (the error then has the code "ENOENT" when it isn't installed) or took too long.
 */
export type Run = (
  command: string[],
  options?: {
    /** One minute, unless something else is said. */
    timeoutMs?: number;
    environment?: Record<string, string>;
    /** Gets each line of both outputs, as soon as it's complete. */
    onLine?: (line: string) => void;
  },
) => Promise<{ code: number; out: string; error: string }>;

/** What is kept of each output, in characters. The rest is read and dropped. */
const longestOutput = 8 * 1024 * 1024;
const longestLine = 64 * 1024;
/** What a program gets to end by itself, and what its children get to let go of the output. */
const graceMs = 3_000;

export const run: Run = (command, options = {}) =>
  new Promise((resolve, reject) => {
    const { timeoutMs = 60_000, environment, onLine } = options;
    const [program = "", ...rest] = command;
    const child = spawn(program, rest, {
      env: { ...process.env, LC_ALL: "C", ...environment },
      stdio: ["ignore", "pipe", "pipe"],
      // In a group of its own, so that its children can be ended with it.
      detached: true,
    });
    const out = collect(child.stdout, onLine);
    const error = collect(child.stderr, onLine);
    const timers: Timer[] = [];
    let late = false;

    function end(signal: "SIGTERM" | "SIGKILL") {
      try {
        if (child.pid) process.kill(-child.pid, signal);
      } catch {
        // It has just ended.
      }
    }
    function settle(code: number | null, signal: NodeJS.Signals | null) {
      for (const timer of timers) clearTimeout(timer);
      child.stdout.destroy();
      child.stderr.destroy();
      if (late) {
        reject(
          new Error(`${program} took longer than ${timeoutMs / 1000} seconds.`),
        );
        return;
      }
      resolve({
        code: code ?? 128 + (signal ? constants.signals[signal] : 0),
        out: out(),
        error: error(),
      });
    }

    timers.push(
      setTimeout(() => {
        late = true;
        end("SIGTERM");
        timers.push(
          setTimeout(() => {
            end("SIGKILL");
            // One that waits for broken hardware can't be ended at all, so nobody waits for it.
            child.unref();
            settle(null, null);
          }, graceMs),
        );
      }, timeoutMs),
    );
    child.once("error", (problem) => {
      for (const timer of timers) clearTimeout(timer);
      reject(problem);
    });
    child.once("close", settle);
    // A service that the program has started can keep the output open for good.
    child.once("exit", (code, signal) => {
      timers.push(setTimeout(() => settle(code, signal), graceMs));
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
