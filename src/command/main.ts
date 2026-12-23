/** The command line for computers that can't be a machine of SnakeDen, such as a Mac. */
import { runCommand } from "./index.ts";
import { endProgram, endWithReader, realTerminal } from "./terminal.ts";

endWithReader();
await endProgram(await runCommand(process.argv.slice(2), realTerminal));
