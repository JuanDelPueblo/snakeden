import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigRepo } from "./apps/config-repo.ts";
import { layoutOf } from "./apps/layout.ts";
import { TestRepo } from "./apps/test-machine.ts";
import { mistakeFinder } from "./mistakes.ts";
import { run, type Run } from "./run.ts";

let folder: string;
let repo: TestRepo;
let commands: string[][];
let find: ReturnType<typeof mistakeFinder>;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "mistakes-"));
  repo = new TestRepo(join(folder, "config"));
  commands = [];
  const watched: Run = (command, options) => {
    commands.push(command);
    return run(command, options);
  };
  find = mistakeFinder({ run: watched, root: folder, machine: "home" });
});
afterEach(() => rmSync(folder, { recursive: true }));

async function look(commit: string) {
  const url = repo.folder;
  await new ConfigRepo({ run, folder: layoutOf(folder).repo, url }).fetch();
  return await find(commit);
}
function write(files: Record<string, string>): string {
  for (const [path, text] of Object.entries(files)) repo.write(path, text);
  return repo.commit();
}
const places = (all: { file: string; line?: number }[]) =>
  all.map(({ file, line }) => (line === undefined ? file : `${file}:${line}`));

const good = "services: { wiki: { image: 'wiki:1.0.0', restart: always } }\n";
const bad = `services:
  wiki:
    image: wiki:1.0.0
    restart: always
    volumes: ["/etc:/config"]
`;

test("a commit that somebody pushed by hand is checked, and only the part about this machine", async () => {
  expect(await look(repo.save("wiki", { "compose.yaml": good }))).toEqual([]);
  const commit = write({
    "home/wiki/compose.yaml": bad,
    "home/machine.toml": "[ups]\nshutdown_after = 5\nshutdown_now = true\n",
    // Nobody else would say that SnakeDen doesn't look at this name.
    "home/films/docker-compose.yml": good,
    // Another machine sees to its own.
    "attic/wiki/compose.yaml": bad,
    "attic/machine.toml": "x = 1\n",
  });
  const found = await look(commit);
  expect(places(found)).toEqual([
    "home/films",
    "home/machine.toml:3",
    "home/wiki/compose.yaml:5",
  ]);
  expect(found[0]!.text).toContain("Rename docker-compose.yml");
});

test("the same content isn't read again, and a correction is seen", async () => {
  const commit = repo.save("wiki", { "compose.yaml": bad });
  expect(await look(commit)).toHaveLength(1);
  commands = [];
  expect(await look(commit)).toHaveLength(1);
  expect(commands).toEqual([]);
  // A commit about something else.
  expect(await look(write({ "notes.md": "Hello" }))).toHaveLength(1);
  expect(commands.some((one) => one.includes("blob"))).toBe(false);
  expect(await look(repo.save("wiki", { "compose.yaml": good }))).toEqual([]);
});
