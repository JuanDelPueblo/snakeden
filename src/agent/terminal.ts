import { closeSync, openSync } from "node:fs";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { ReadStream } from "node:tty";
import { AgentProblem } from "./system.ts";

/**
 * Asks for something that nobody should see while it's typed. It uses the terminal itself, because the
 * command that joins a machine comes through a pipe.
 */
export async function askOnTerminal(question: string): Promise<string> {
  let handle: number;
  try {
    handle = openSync("/dev/tty", "r");
  } catch {
    throw new AgentProblem(
      "Run the command in a terminal, where you can type the key.",
    );
  }
  const input = new ReadStream(handle);
  const lines = createInterface({
    input,
    output: new Writable({ write: (_chunk, _encoding, done) => done() }),
    terminal: true,
    historySize: 0,
  });
  // Only now does the terminal show nothing any more. Whoever has the key in the clipboard is quick.
  process.stdout.write(`${question} `);
  try {
    return await new Promise<string>((resolve, reject) => {
      lines.once("line", resolve);
      const stop = () => reject(new AgentProblem("Stopped."));
      lines.once("SIGINT", stop);
      lines.once("close", stop);
    });
  } finally {
    lines.close();
    input.destroy();
    process.stdout.write("\n");
    try {
      closeSync(handle);
    } catch {
      // The stream has closed it already.
    }
  }
}
