import { expect, test } from "bun:test";
import { join } from "node:path";

const module = JSON.stringify(join(import.meta.dir, "terminal.ts"));

test("a secret answer arrives and isn't shown", async () => {
  let shown = "";
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      `const { askInTerminal: ask } = await import(${module});
      const name = await ask("Name:");
      const secret = await ask("Password:", { secret: true });
      console.log("Got " + name + " " + secret.length);`,
    ],
    {
      terminal: {
        data(terminal, data) {
          const before = shown;
          shown += new TextDecoder().decode(data);
          const asks = (what: string) =>
            shown.includes(what) && !before.includes(what);
          if (asks("Name:")) terminal.write("Alex\r");
          if (asks("Password:")) terminal.write("hunter-2\r");
        },
      },
    },
  );
  expect(await child.exited).toBe(0);
  child.terminal?.close();
  expect(shown).toContain("Got Alex 8");
  expect(shown).not.toContain("hunter-2");
});
