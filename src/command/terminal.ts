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
      const answer = await lines.question(`${harmless(question)} [y/N] `);
      return /^y(es)?$/i.test(answer.trim());
    } finally {
      lines.close();
    }
  },
};

/** Ends the program once everything that was said is on its way. Otherwise a pipe gets only the first part. */
export async function endProgram(code: number): Promise<never> {
  await Promise.all(
    [process.stdout, process.stderr].map(
      (stream) => new Promise<void>((resolve) => stream.end(() => resolve())),
    ),
  );
  process.exit(code);
}

/** Whoever reads may have enough before the end, as "head" does. */
export function endWithReader(): void {
  process.stdout.on("error", () => process.exit(0));
}
