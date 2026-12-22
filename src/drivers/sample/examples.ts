import type { Database } from "bun:sqlite";
import type { SampleKind } from "../../core/settings.ts";
import type {
  AppRecord,
  UndoNote,
} from "../../features/apps/install/records.ts";
import { dataFolderOf, makeFolder } from "./data.ts";
import { declarationFor, declarationOf, fileOf } from "./files.ts";
import { firstCommit, home, type Homelab, paperless } from "./homelab.ts";

/**
 * What the den has done before in the pretend homelab: an update that went wrong, an app whose data was
 * kept, and an install that stopped. The homelab and the database each have their half of it.
 */

const cloud = "cloud-server";
const GB = 1e9;
const minute = 60_000;
const day = 24 * 60 * minute;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

const letters = `${home}/paperless-ngx`;
const recipes = `${home}/recipes`;
const links = `${cloud}/linkding`;
const mark = (id: string) => `example ${id}`;
const copy = "snakeden-example";
const update = "example/homelab#40";
const recipesKey = "RECIPES_SECRET_KEY";

const dataOf = (id: string) => {
  const name = id.split("/")[1]!;
  return {
    id: `tank/apps/${name}`,
    path: `${dataFolderOf(home)}/${name}`,
    stamp: mark(id),
  };
};

const linksCompose = `services:
  linkding:
    image: sissbruecker/linkding:1.44.1
    restart: unless-stopped
    labels:
      homepage.name: Linkding
      homepage.description: Bookmarks with tags
      homepage.icon: linkding.svg
      homepage.href: https://linkding.example.com
    volumes:
      - ${dataFolderOf(cloud)}/linkding/data:/etc/linkding/data
`;

const recipesCompose = `services:
  mealie:
    image: ghcr.io/mealie-recipes/mealie:v3.7.0
    restart: unless-stopped
    environment:
      SECRET: \${SECRET}
    volumes:
      - ${dataOf(recipes).path}/data:/app/data
`;

export function addExamples(homelab: Homelab): void {
  const { folders, secrets, git, arrived } = homelab;
  const old = folders.find(({ path }) => path === dataOf(letters).path)!;
  old.apart!.stamp = mark(letters);
  old.apart!.copies.set(copy, { bytes: old.bytes - GB, holds: "before" });
  arrived.push({
    update: {
      id: update,
      commit: "40".repeat(20),
      url: "https://github.com/example/homelab/pull/40",
      changes: [{ service: "web", from: "2.20.2", to: "2.20.3" }],
      major: false,
      hasNotes: false,
      files: [fileOf(letters)],
      images: { web: paperless },
    },
  });

  const kept = makeFolder(home, "recipes", 1.8 * GB, mark(recipes));
  kept.apart!.stamp = mark(recipes);
  secrets.set(recipesKey, { mark: mark(recipes) });
  folders.push(kept, makeFolder(cloud, "linkding", 0, mark(links)));
  git.set(fileOf(links), linksCompose);
  git.set(declarationOf(links), declarationFor(links, {}));
}

/** The pretend homelab forgets everything when it stops, so the den has to forget what it made there too. */
export function writeExamples(database: Database, kind: SampleKind): void {
  for (const table of ["app_records", "app_undo", "blocked_versions"]) {
    database.run(`DELETE FROM ${table}`);
  }
  if (kind !== "homelab") return;

  const note: UndoNote = {
    id: Bun.randomUUIDv7("hex", Date.now() - 50 * minute),
    appId: letters,
    at: ago(50 * minute),
    updateId: update,
    images: {
      web: { from: paperless.replace("2.20.3", "2.20.2"), to: paperless },
    },
    data: dataOf(letters),
    restoresData: true,
    leaves: [],
    snapshots: [copy],
    snapshot: copy,
    bytes: 61 * GB,
    isInGit: true,
  };
  database
    .query("INSERT INTO app_undo (id, app_id, content) VALUES (?, ?, ?)")
    .run(note.id, letters, JSON.stringify(note));

  const records: AppRecord[] = [
    {
      id: recipes,
      machineId: home,
      name: "recipes",
      title: "Recipes",
      icon: "https://cdn.jsdelivr.net/gh/homarr-labs/dashboard-icons/svg/mealie.svg",
      since: ago(12 * day),
      stage: "kept",
      has: ["data", "secrets"],
      dataBytes: 1.8 * GB,
      made: {
        mark: mark(recipes),
        template: "mealie",
        compose: recipesCompose,
        composeFile: fileOf(recipes),
        secrets: { SECRET: recipesKey },
        random: [{ name: "SECRET", length: 64 }],
        chosen: [],
        hasSecrets: true,
        data: {
          place: "tank/apps",
          path: dataOf(recipes).path,
          folders: ["data"],
          apart: dataOf(recipes),
          job: "example-recipes",
          isMade: true,
        },
      },
    },
    {
      id: links,
      machineId: cloud,
      name: "linkding",
      title: "Linkding",
      icon: "https://cdn.jsdelivr.net/gh/homarr-labs/dashboard-icons/svg/linkding.svg",
      since: ago(25 * minute),
      stage: "installing",
      has: ["data", "files"],
      made: {
        mark: mark(links),
        compose: linksCompose,
        composeFile: fileOf(links),
        secrets: {},
        random: [],
        chosen: [],
        hasSecrets: true,
        data: {
          path: `${dataFolderOf(cloud)}/linkding`,
          folders: ["data"],
          job: "example-linkding",
          isMade: true,
        },
        commit: firstCommit,
        url: "https://linkding.example.com",
      },
    },
  ];
  const insert = database.query(
    "INSERT INTO app_records (app_id, content) VALUES (?, ?)",
  );
  for (const record of records) insert.run(record.id, JSON.stringify(record));
}
