import type { Host } from "./types.ts";

const tenMinutes = 10 * 60 * 1000;

export const host: Host = {
  async run(command, { input, environment, timeout = tenMinutes } = {}) {
    let child;
    try {
      child = Bun.spawn(command, {
        stdin: input === undefined ? "ignore" : new Blob([input]),
        stdout: "pipe",
        stderr: "pipe",
        env: { ...withoutAnswers(process.env), ...environment },
        // Its own process group, so that the timeout also ends the programs that it started. They
        // would keep the pipes open. It has no terminal either, so nothing can wait for an answer.
        detached: true,
      });
    } catch {
      return {
        code: 127,
        out: "",
        error: `The program ${command[0]} is missing.`,
      };
    }
    let late = false;
    const timer = setTimeout(() => {
      late = true;
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        // It ended in the meantime.
      }
    }, timeout);
    const [out, error, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    clearTimeout(timer);
    if (!late) return { code, out, error };
    const seconds = Math.round(timeout / 1000);
    return {
      code: 124,
      out,
      error:
        `${error}\nStopped, because it took longer than ${seconds} seconds.`.trim(),
    };
  },
};

/** The answers hold secrets that no other program needs. */
function withoutAnswers(environment: Record<string, string | undefined>) {
  return Object.fromEntries(
    Object.entries(environment).filter(
      ([name]) => !name.startsWith("SNAKEDEN_"),
    ),
  );
}
