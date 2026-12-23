import { createInterface } from "node:readline/promises";
import type { Terminal } from "./options.ts";

/**
 * Text that an app has written could move the cursor, change the title of the window or put something
 * into the clipboard. JSON has none of that, because it writes these signs as numbers.
 */
export const harmless = (text: string): string =>
  Bun.stripANSI(text).replace(/[^\P{Cc}\n\t]/gu, "");

export const realTerminal: Terminal = {
  out: (text) => void process.stdout.write(`${harmless(text)}\n`),
  error: (text) => void process.stderr.write(`${harmless(text)}\n`),
  async ask(question) {
    if (!process.stdin.isTTY || !process.stderr.isTTY) return undefined;
    const lines = createInterface({
      input: process.stdin,
      output: process.stderr,
    });
    try {
      return await new Promise<boolean>((resolve) => {
        lines
          .question(`${harmless(question)} [y/N] `)
          .then((answer) => resolve(/^y(es)?$/i.test(answer.trim())))
          .catch(() => resolve(false));
        // Ctrl+D and Ctrl+C mean no. Without this, the program would end as if all was well.
        lines.once("close", () => resolve(false));
        lines.once("SIGINT", () => resolve(false));
      });
    } finally {
      lines.close();
    }
  },
};

/** Ends the program once everything that was said is on its way. Otherwise a pipe gets only the first part. */
export async function endProgram(code: number): Promise<never> {
  // An answer that nobody got is a failure too, for example on a full disk. `endWithReader` ends it then.
  await Promise.all(
    [process.stdout, process.stderr].map(
      (stream) => new Promise<void>((resolve) => stream.end(() => resolve())),
    ),
  );
  process.exit(code);
}

/**
 * Whoever reads may have enough before the end, as "head" does. Then it ends like every other program in
 * a pipe. When the output can't be written, for example on a full disk, that is a failure.
 */
export function endWithReader(): void {
  for (const stream of [process.stdout, process.stderr]) {
    stream.on("error", (error: NodeJS.ErrnoException) =>
      process.exit(error.code === "EPIPE" ? 141 : 1),
    );
  }
}
