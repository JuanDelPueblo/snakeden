import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigRepo } from "./apps/config-repo.ts";
import { layoutOf } from "./apps/layout.ts";
import { TestRepo } from "./apps/test-machine.ts";
import { mistakeFinder, toMistakes } from "./mistakes.ts";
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

test("everything about this machine is checked, and nothing about others", async () => {
  expect(await look(repo.save("wiki", { "compose.yaml": good }))).toEqual([]);
  const commit = write({
    "home/wiki/compose.yaml": bad,
    "home/machine.toml": `docker_socket = ["coming"]

[ups]
shutdown_after = 5
shutdown_now = true
`,
    // Nobody else would say that SnakeDen doesn't look at this name.
    "home/films/docker-compose.yml": good,
    // Only notes, and an app on the way.
    ...{ "home/docs/README.md": "Hello", "home/.vscode/x.json": "{}" },
    "home/empty/.gitkeep": "",
    // Another machine sees to its own.
    "attic/wiki/compose.yaml": bad,
    "attic/machine.toml": "x = 1\n",
  });
  const found = await look(commit);
  expect(places(found)).toEqual([
    "home/machine.toml:5",
    "home/films",
    "home/wiki/compose.yaml:5",
  ]);
  expect(found.map(({ kind, stopsMachine }) => [kind, stopsMachine])).toEqual([
    [undefined, true],
    ["folder", undefined],
    [undefined, undefined],
  ]);
  expect(found[1]!.text).toContain("Rename docker-compose.yml");
});

test("a file that isn't there is told apart from one that is wrong", async () => {
  const commit = write({
    "home/wiki/compose.yaml": good,
    "home/wiki/secrets.env.example": "KEY=\n",
    // Its name has no dot, and it's no folder.
    "home/wiki/secrets/password": "hello",
  });
  const found = await look(commit);
  expect(found.map(({ file, kind }) => [file, kind])).toEqual([
    [".sops.yaml", "missing"],
    ["home/wiki/secrets.env", "missing"],
    ["home/wiki/secrets/password", undefined],
  ]);
});

test("an app that is too large hides nothing, and what others need of it still counts", async () => {
  const web = `http:
  middlewares: { login: { forwardAuth: { address: "http://login" } } }
`;
  const uses = `http:
  routers:
    wiki: { rule: "Host(\`wiki.example.com\`)", service: api@internal, middlewares: [login] }
`;
  const many = Object.fromEntries(
    Array.from({ length: 501 }, (_, i) => [`home/login/data/${i}.txt`, `${i}`]),
  );
  const commit = write({
    ...many,
    "home/machine.toml": 'docker_socket = ["login"]\n',
    "home/login/compose.yaml": good,
    "home/login/traefik.yaml": web,
    "home/wiki/compose.yaml": good,
    "home/wiki/traefik.yaml": uses,
  });
  const found = await look(commit);
  expect(found.map(({ file, text }) => `${file} ${text}`)).toContainEqual(
    expect.stringMatching(/^home\/login The folder of this app is too large/),
  );
  expect(JSON.stringify(found)).not.toContain("middleware");
});

test("many files need only a few Gits, and arrive as they are", async () => {
  const texts = Object.fromEntries(
    Array.from({ length: 60 }, (_, i) => [
      `home/app-${i}/notes.txt`,
      `${i} blob ä\n\n${"x".repeat(i)}`,
    ]),
  );
  const commit = write(texts);
  const own = new ConfigRepo({
    run: (command, options) => {
      commands.push(command);
      return run(command, options);
    },
    ...{ folder: layoutOf(folder).repo, url: repo.folder },
  });
  await own.fetch();
  const home = await own.folderAt(commit, "home");
  commands = [];
  const { texts: read } = await own.textsBelow(home!);
  expect(commands).toHaveLength(2);
  for (const [path, text] of Object.entries(texts)) {
    expect(read.get(path.slice("home/".length))).toBe(text);
  }
});

test("a strange name or text still fits into a report", () => {
  const long = `home/wiki/${"a/".repeat(600)}x`;
  const text = `The service "w\uD800" ${"is wrong ".repeat(500)}`;
  const level = "error" as const;
  const found = toMistakes(
    [
      { file: long, line: 3, text, level },
      { file: "home/wiki/a\uD800", text, level },
    ],
    new Map([[long, ""]]),
  );
  expect(found).toMatchObject([
    { file: "home/wiki", kind: "folder" },
    { file: "home/wiki", kind: "folder" },
  ]);
  for (const one of found) {
    expect(one.line).toBeUndefined();
    expect(one.text.isWellFormed() && one.text.length <= 1000).toBe(true);
  }
});

test("the same content isn't read again, and a correction is seen", async () => {
  const commit = repo.save("wiki", { "compose.yaml": bad });
  expect(await look(commit)).toHaveLength(1);
  commands = [];
  expect(await look(commit)).toHaveLength(1);
  expect(commands).toEqual([]);
  // A commit about something else.
  expect(await look(write({ "notes.md": "Hello" }))).toHaveLength(1);
  expect(
    commands.some((one) => one.some((word) => word.startsWith("--batch"))),
  ).toBe(false);
  expect(await look(repo.save("wiki", { "compose.yaml": good }))).toEqual([]);
});
