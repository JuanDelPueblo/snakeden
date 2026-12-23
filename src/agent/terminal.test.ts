import { expect, test } from "bun:test";
import { join } from "node:path";

const module = JSON.stringify(join(import.meta.dir, "terminal.ts"));

test("a key that is pasted at once arrives and isn't shown", async () => {
  let shown = "";
  const child = Bun.spawn(
    [
      // The command from "Add machine" comes through a pipe, so the program has to find the terminal itself.
      ...["sh", "-c"],
      `true | "$0" -e "$1"`,
      process.execPath,
      `const { askOnTerminal } = await import(${module});
      const key = await askOnTerminal("The key:");
      console.log("Got " + key.length);
      process.exit();`,
    ],
    {
      terminal: {
        data(terminal, data) {
          const before = shown;
          shown += new TextDecoder().decode(data);
          if (shown.includes("The key:") && !before.includes("The key:")) {
            terminal.write("a-secret-key\r");
          }
        },
      },
    },
  );
  expect(await child.exited).toBe(0);
  child.terminal?.close();
  expect(shown).toContain("Got 12");
  expect(shown).not.toContain("a-secret-key");
});
