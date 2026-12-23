import { expect, test } from "bun:test";
import { join } from "node:path";
import { Glob } from "bun";
import { badStartsIn, shellTexts, type Text, textsIn } from "./texts.ts";

const root = join(import.meta.dir, "..");

/** Texts that may begin like this all the same, with the reason. */
const exceptions = new Map([
  [
    "src/drivers/sample/messages.ts",
    "Messages in the inbox are from other programs, which write as they like.",
  ],
  [
    "src/config/check-app.ts",
    "Another branch changes this file. Take this out once that is merged.",
  ],
]);

/** Nobody but us reads what these files say. */
const isForUs = (path: string) =>
  /\.test\.ts$|\/(test|fake)-|\/whole-system|\/two-dens|\/dev-components/.test(
    path,
  );

async function badTexts(): Promise<string[]> {
  const bad: string[] = [];
  const look = (path: string, texts: Text[]) => {
    for (const { text, line } of texts) {
      for (const start of badStartsIn(text)) {
        bad.push(`${path}:${line} ${start}`);
      }
    }
  };
  const code = new Glob("src/**/*.{ts,tsx}").scan(root);
  for await (const path of code) {
    if (isForUs(path) || exceptions.has(path)) continue;
    const source = await Bun.file(join(root, path)).text();
    look(path, textsIn(source, path.endsWith(".tsx")));
  }
  for (const pattern of [
    "src/**/*.sh",
    "image/{root,install}/**/*",
    "templates/**/*.toml",
  ]) {
    for await (const path of new Glob(pattern).scan(root)) {
      look(path, shellTexts(await Bun.file(join(root, path)).text()));
    }
  }
  return bad.sort();
}

test("no text begins with a word that says nothing", async () => {
  // docs/interface.md, "Write text", says how to write them.
  expect(await badTexts()).toEqual([]);
});

test("texts are found wherever people read them, and nowhere else", () => {
  const found = (source: string) =>
    textsIn(source, true).flatMap(({ text }) => badStartsIn(text));
  expect(
    found(`
      // It is a comment.
      /** What this does. */
      const a = <p>It fails.</p>;
      const b = <Note title="What is wrong">Fine. This is bad.</Note>;
      const c = <p>{name} is off. It's <b>sad</b>.</p>;
      const d = <p>{isOff ? "There is nothing" : "This app is off"}</p>;
      throw new Problem(\`\${why} There are \${count} of them.\`);
      console.log("It works");
      throw new Error("What a mess");
      type It = "It is a type";
    `),
  ).toEqual([
    "It fails.",
    "This is bad.",
    "What is wrong",
    "It's sad.",
    "There is nothing",
    "There are … of them.",
  ]);
});
