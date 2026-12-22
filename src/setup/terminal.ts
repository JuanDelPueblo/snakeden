import { createInterface } from "node:readline";
import { Writable } from "node:stream";

/** Asks a person one question. A secret one doesn't show what they type. */
export type Ask = (
  question: string,
  options?: { secret?: boolean },
) => Promise<string>;

export function hasTerminal(): boolean {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

export const askInTerminal: Ask = (question, { secret = false } = {}) => {
  let silent = false;
  const output = new Writable({
    write(chunk, _encoding, done) {
      if (!silent) process.stdout.write(chunk);
      done();
    },
  });
  const lines = createInterface({
    input: process.stdin,
    output,
    terminal: true,
    historySize: 0,
  });
  return new Promise((resolve) => {
    let answered = false;
    lines.question(`${question} `, (answer) => {
      answered = true;
      lines.close();
      if (secret) process.stdout.write("\n");
      resolve(answer);
    });
    silent = secret;
    lines.on("SIGINT", () => lines.close());
    // Also when someone presses Ctrl+C or Ctrl+D, or the terminal is gone.
    lines.on("close", () => {
      if (answered) return;
      process.stdout.write("\nStopped. Nothing was changed.\n");
      process.exit(130);
    });
  });
};
