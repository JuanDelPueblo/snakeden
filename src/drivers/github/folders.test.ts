import { afterEach, beforeEach, expect, test } from "bun:test";
import { contentId } from "../../core/content-id.ts";
import { connect } from "./api.ts";
import { fakeGithub, token } from "./fake-github.ts";
import { configFolders } from "./folders.ts";

const repo = "example/config";
let github: Awaited<ReturnType<typeof fakeGithub>>;
let folders: ReturnType<typeof configFolders>;

beforeEach(async () => {
  github = await fakeGithub(repo, {
    "home/machine.toml": 'pools = ["tank"]\n',
    "home/wiki/compose.yaml": "services: {}\n",
    "home/wiki-2/compose.yaml": "services: {}\n",
    "README.md": "Hello\n",
  });
  folders = configFolders(connect(github.api, repo, token), repo, 5);
});
afterEach(() => github.stop());

const files = {
  "compose.yaml": "services:\n  notes: { image: 'ä' }\n",
  "files/a.conf": "x\n",
};
const notes = { folder: "home/notes", files, message: "Install Notes" };
const idsOf = (all: Record<string, string>) =>
  Object.fromEntries(
    Object.entries(all).map(([path, text]) => [path, contentId(text)]),
  );

test("a new folder arrives with one commit, and everything else stays", async () => {
  await folders.addFolder(notes);
  expect(await github.log()).toEqual(["Install Notes", "Start"]);
  expect(await github.file("home/notes/compose.yaml")).toBe(
    files["compose.yaml"],
  );
  const { files: all } = await folders.readConfig(
    (path) => !path.includes("wiki"),
  );
  expect(Object.fromEntries(all)).toEqual({
    "README.md": "Hello\n",
    "home/machine.toml": 'pools = ["tank"]\n',
    "home/notes/compose.yaml": files["compose.yaml"],
    "home/notes/files/a.conf": "x\n",
    // Nobody has asked for those.
    "home/wiki/compose.yaml": "",
    "home/wiki-2/compose.yaml": "",
  });
});

test("the same folder once more changes nothing, and another one is refused", async () => {
  await folders.addFolder(notes);
  await folders.addFolder(notes);
  expect(await github.log()).toHaveLength(2);
  await expect(
    folders.addFolder({ ...notes, files: { "compose.yaml": "other" } }),
  ).rejects.toThrow("Git has a folder home/notes already.");
  await expect(
    folders.addFolder({ ...notes, folder: "home/wiki" }),
  ).rejects.toThrow("already");
});

test("only the folder of one app can change", async () => {
  for (const folder of ["home", "", "../x/y", "home/a/b", "home/.."]) {
    await expect(folders.addFolder({ ...notes, folder })).rejects.toThrow();
    await expect(folders.removeFolder(folder, "x")).rejects.toThrow();
  }
  for (const path of ["../wiki/compose.yaml", "/x", "a//b", "a/../../b", ""]) {
    await expect(
      folders.addFolder({ ...notes, files: { [path]: "x" } }),
    ).rejects.toThrow("outside");
  }
  expect(await github.log()).toEqual(["Start"]);
});

test("a push of somebody else at the same moment isn't lost", async () => {
  let isFirst = true;
  github.intercept((name, go) => {
    if (!name.startsWith("PATCH") || !isFirst) return undefined;
    isFirst = false;
    return github.push("main", { "README.md": "Changed\n" }).then(go);
  });
  await folders.addFolder(notes);
  expect(await github.log()).toEqual([
    "Install Notes",
    "Another change",
    "Start",
  ]);
  expect(await github.file("README.md")).toBe("Changed\n");
});

test("a lost answer doesn't make a second commit", async () => {
  let isFirst = true;
  github.intercept((name, go) => {
    if (!name.startsWith("PATCH") || !isFirst) return undefined;
    isFirst = false;
    return go().then(() => new Response("", { status: 502 }));
  });
  await folders.addFolder(notes);
  expect(await github.log()).toEqual(["Install Notes", "Start"]);
});

test("the rules of the repository are named", async () => {
  github.protect("Repository rule violations found\n\nChanges must be made");
  await expect(folders.addFolder(notes)).rejects.toThrow(
    "The rules of the repository don't let SnakeDen change the branch main.",
  );
});

test("a folder goes away with one commit, and its neighbours stay", async () => {
  await folders.removeFolder("home/wiki", "Remove Wiki");
  expect(await github.log()).toEqual(["Remove Wiki", "Start"]);
  await expect(github.file("home/wiki/compose.yaml")).rejects.toThrow();
  expect(await github.file("home/wiki-2/compose.yaml")).toBe("services: {}\n");
  await folders.removeFolder("home/wiki", "Remove Wiki");
  expect(await github.log()).toHaveLength(2);
});

test("what somebody has changed since an install isn't taken away", async () => {
  await folders.addFolder(notes);
  await github.push("main", { "home/notes/files/a.conf": "y\n" });
  await expect(
    folders.removeFolder("home/notes", "Take Notes out", idsOf(files)),
  ).rejects.toThrow("Somebody has changed home/notes in Git since then");
  const changed = { ...files, "files/a.conf": "y\n" };
  await folders.removeFolder("home/notes", "Take Notes out", idsOf(changed));
  expect((await github.log())[0]).toBe("Take Notes out");
});
