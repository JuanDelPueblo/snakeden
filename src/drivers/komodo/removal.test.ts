import { expect, test } from "bun:test";
import { gitFile } from "../../core/drivers.ts";
import type { Client } from "./api.ts";
import { writeDeclaration } from "./declaration.ts";
import { appInstalls } from "./installs.ts";

const repo = "me/homelab";
const at = (path: string) => gitFile(repo, "main", path);

/** The entry of an app called "notes" in this folder of the repository. */
const entry = (folder: string, name = "notes") =>
  writeDeclaration({
    name,
    server: "home",
    tags: [],
    folder,
    fileName: "compose.yaml",
    source: { linked_repo: "config" },
    secrets: {},
  });
const ours = entry("home/notes");
const foreign = entry("attic/notes");
const films = entry("home/films", "films");

/** A Komodo that reads `paths` of a repository with these files and has the app from the attic. */
function setUp(paths: string[], files: Record<string, string>, isAdmin = true) {
  const stack = (name: string, run_directory: string) => ({
    id: name,
    name,
    template: false,
    info: {
      server_id: "s1",
      git_provider: "github.com",
      repo,
      branch: "main",
    },
    config: { linked_repo: "r1", run_directory },
  });
  const stacks = [stack("notes", "attic/notes"), stack("films", "home/films")];
  const replies: Record<string, unknown> = {
    ListServers: [{ id: "s1", name: "home", info: { state: "Ok" } }],
    ListStacks: stacks,
    ListFullStacks: stacks,
    ListFullRepos: [
      {
        _id: { $oid: "r1" },
        name: "config",
        config: { git_provider: "github.com", repo, branch: "main" },
      },
    ],
    ListFullResourceSyncs: [
      {
        name: "config",
        config: {
          linked_repo: "r1",
          include_resources: true,
          resource_path: paths,
        },
        info: {
          remote_contents: Object.entries(files)
            .filter(([path]) => path.endsWith(".toml"))
            .map(([path, contents]) => ({ path, contents })),
        },
      },
    ],
  };
  const client = {
    getUser: async () => ({ admin: isAdmin }),
    read: async (type: string) => replies[type] ?? [],
  } as unknown as Client;
  const installs = appInstalls(
    client,
    { name: repo },
    [{ id: "home", name: "Home", komodoServer: "home" }],
    () => [],
    () => {},
  );
  return async (composeFile?: string) => {
    const changes = await installs.planRemoval(
      "home/notes",
      async (file) => {
        const text = files[file.replace(/^[^:]*:/, "")];
        return text === undefined ? undefined : { file, version: "1", text };
      },
      composeFile,
    );
    return Object.fromEntries(
      changes.map(({ file, text }) => [file, text ?? "deleted"]),
    );
  };
}

const composeFiles = {
  "home/notes/compose.yaml": "ours",
  "attic/notes/compose.yaml": "foreign",
  "home/films/compose.yaml": "films",
};

test("in a file for all apps, only the entry with the files of the install goes", async () => {
  for (const [text, left] of [
    [films + ours + foreign, films + foreign],
    [films + foreign + ours, films + foreign],
  ] as const) {
    const plan = setUp(["all.toml"], { ...composeFiles, "all.toml": text });
    expect(await plan(at("home/notes/compose.yaml"))).toEqual({
      [at("home/notes/compose.yaml")]: "deleted",
      [at("all.toml")]: left,
    });
    // Nobody can tell which of the two is meant.
    await expect(plan()).rejects.toThrow("Remove its entry there by hand");
  }
});

test("with a file for each app, the one of another app with the same name stays", async () => {
  const plan = setUp(["."], {
    ...composeFiles,
    "home/notes/komodo.toml": ours,
    "attic/notes/komodo.toml": foreign,
    "home/films/komodo.toml": `${films}\n`
      .replace("tags = []\n", "")
      .replace("[stack.config]", 'after = ["notes"]\n[stack.config]'),
  });
  expect(await plan(at("home/notes/compose.yaml"))).toEqual({
    [at("home/notes/compose.yaml")]: "deleted",
    [at("home/notes/komodo.toml")]: "deleted",
  });
});

test("an entry of another repository or branch isn't the one of the install", async () => {
  const source = (more: object) =>
    ours.replace(
      'linked_repo = "config"\n',
      Object.entries({ repo, branch: "main", ...more })
        .map(([key, value]) => `${key} = "${value}"\n`)
        .join(""),
    );
  const planWith = (text: string) =>
    setUp(["all.toml"], { ...composeFiles, "all.toml": films + text })(
      at("home/notes/compose.yaml"),
    );
  expect(await planWith(source({}))).toHaveProperty([at("all.toml")], films);
  for (const more of [
    { repo: "me/other" },
    { branch: "live" },
    { git_provider: "git.example.com" },
  ]) {
    expect(await planWith(source(more))).toEqual({
      [at("home/notes/compose.yaml")]: "deleted",
    });
  }
});

test("a Compose file that another app uses too stays", async () => {
  const plan = setUp(["all.toml"], {
    ...composeFiles,
    "all.toml": films + entry("home/films"),
  });
  expect(await plan(at("home/films/compose.yaml"))).toEqual({
    [at("all.toml")]: films,
  });
});

test("a machine whose Docker is silent has no list of what it runs", async () => {
  const refusal = {
    status: 500,
    server: "komodo",
    result: { error: "error trying to connect", trace: [] },
  };
  const client = {
    getUser: async () => ({ admin: true }),
    read: async (type: string) => {
      if (type === "InspectContainer") throw refusal;
      return type === "ListServers"
        ? [{ id: "s1", name: "home", info: { state: "Ok" } }]
        : [];
    },
  } as unknown as Client;
  const { usersOf } = appInstalls(
    client,
    { name: repo },
    [{ id: "home", name: "Home", komodoServer: "home" }],
    () => [],
    () => {},
  );
  expect(await usersOf("home", "/srv/apps/notes").catch(String)).toBe(
    "Problem: Docker doesn't answer. Restart the machine if this lasts.",
  );
});

test("a removal that Komodo would refuse at its end isn't even offered", async () => {
  const plan = setUp(["home"], composeFiles, false);
  expect(await plan().catch(String)).toBe(
    "Problem: SnakeDen can't remove apps, because only an admin of Komodo can do that. In Komodo, open Settings, then Users, and make the user of SnakeDen's key an admin.",
  );
});
