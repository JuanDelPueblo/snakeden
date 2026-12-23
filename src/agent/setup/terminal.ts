import { createInterface } from "node:readline";
import { Writable } from "node:stream";

/** Asks a person one question. A secret one doesn't show what they type. */
export type Ask = (
  question: string,
  options?: { secret?: boolean },
) => Promise<string>;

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
      process.stdout.write(
        `${leavePage}\nStopped. Run "snakeden setup" again to go on from here.\n`,
      );
      process.exit(130);
    });
  });
};

// Terminals have a second page. What was on it is gone afterwards, also when somebody scrolls back.
const openPage = "\u001b[?1049h\u001b[2J\u001b[H";
const leavePage = "\u001b[?1049l";

/** Shows something that shouldn't stay on the screen, until the person presses Enter. */
export async function showOnce(text: string, ask: Ask): Promise<void> {
  process.stdout.write(`${openPage}${text}\n\n`);
  await ask("Press Enter when you have saved it.");
  process.stdout.write(leavePage);
}
