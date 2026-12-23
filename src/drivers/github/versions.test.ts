import { expect, test } from "bun:test";
import { imageChanges, takeImagesBack } from "./versions.ts";

const file = `# Films
x-common: &common
  restart: unless-stopped
services:
  jellyfin:
    <<: *common
    image: jellyfin/jellyfin:10.11.4 # keep
    command: |
      run
      image: jellyfin/jellyfin:10.11.4
  database:
    image: "registry.example.com:5000/postgres:17.2-alpine"
`;
const digest = (letter: string) => `sha256:${letter.repeat(64)}`;

function change(from: string, to: string, base = file) {
  const after = base.replace(from, to);
  expect(after).not.toBe(base);
  return imageChanges(base, after);
}

test("versions of images are found, with their services and what is major", () => {
  expect(change("10.11.4 #", "10.11.5 #")).toEqual([
    {
      service: "jellyfin",
      before: "jellyfin/jellyfin:10.11.4",
      image: "jellyfin/jellyfin:10.11.5",
      from: "10.11.4",
      to: "10.11.5",
      major: false,
    },
  ]);
  expect(change("17.2-alpine", "18.0-alpine")).toEqual([
    {
      service: "database",
      before: "registry.example.com:5000/postgres:17.2-alpine",
      image: "registry.example.com:5000/postgres:18.0-alpine",
      from: "17.2-alpine",
      to: "18.0-alpine",
      major: true,
    },
  ]);
});

test("an update is taken back line by line, and nothing else changes", () => {
  const updated = file
    .replace("10.11.4 #", "10.11.5 #")
    .replace("# Films", "# Films and series");
  const changes = change("10.11.4 #", "10.11.5 #")!;
  expect(takeImagesBack(updated, changes)).toBe(
    file.replace("# Films", "# Films and series"),
  );
  // Another service that has the same image on purpose keeps it.
  const twin = `${updated}  other:\n    image: jellyfin/jellyfin:10.11.5\n`;
  expect(takeImagesBack(twin, changes)).toBe(
    twin.replace("10.11.5 #", "10.11.4 #"),
  );
  const crlf = updated.replaceAll("\n", "\r\n");
  expect(takeImagesBack(crlf, changes)).toBe(
    crlf.replace("10.11.5 #", "10.11.4 #"),
  );
  const newer = updated.replace("10.11.5 #", "10.11.6 #");
  expect(takeImagesBack(newer, changes)).toBeUndefined();
});

test("a new build of the same version is told apart by its digest", () => {
  const pinned = file.replace("10.11.4 #", `10.11.4@${digest("a")} #`);
  expect(change(digest("a"), digest("b"), pinned)).toMatchObject([
    { from: "10.11.4 (aaaaaaa)", to: "10.11.4 (bbbbbbb)", major: false },
  ]);
  expect(change("10.11.4 #", `10.11.4@${digest("a")} #`)).toMatchObject([
    { from: "10.11.4", to: "10.11.4 (aaaaaaa)" },
  ]);
});

test("a digest that comes or goes with a version is shown, because it alone decides what runs", () => {
  const pinned = file.replace("10.11.4 #", `10.11.4@${digest("a")} #`);
  const old = `10.11.4@${digest("a")}`;
  expect(change(old, `10.11.5@${digest("b")}`, pinned)).toMatchObject([
    { from: "10.11.4 (aaaaaaa)", to: "10.11.5 (bbbbbbb)", major: false },
  ]);
  expect(change(old, "10.11.5", pinned)).toMatchObject([
    { from: "10.11.4 (aaaaaaa)", to: "10.11.5" },
  ]);
});

test("an image in a shared section counts for the services that use it", () => {
  const shared = `x-app: &app
  image: example/app:1.0
services:
  web:
    <<: *app
  worker:
    <<: *app
`;
  expect(change("1.0", "1.1", shared)).toMatchObject([
    { service: "web", to: "1.1" },
    { service: "worker", to: "1.1" },
  ]);
});

test("anything besides versions makes it something else", () => {
  const cases: [string, string][] = [
    // Another image, also when only its registry differs.
    ["jellyfin/jellyfin:10.11.4 #", "evil/jellyfin:10.11.5 #"],
    ["registry.example.com:5000", "registry.example.com:5001"],
    // Looks like an image, but is part of a command.
    [
      "      image: jellyfin/jellyfin:10.11.4",
      "      image: jellyfin/jellyfin:10.11.5",
    ],
    ["restart: unless-stopped", "restart: always"],
    ["    command:", "    privileged: true\n    command:"],
    ["# Films", "# Series"],
    ["10.11.4 #", "${VERSION} #"],
    ["10.11.4 # keep", "10.11.5 # other"],
    ["17.2-alpine", '18"\n    user: "0'],
  ];
  for (const [from, to] of cases) {
    expect([to, change(from, to)]).toEqual([to, undefined]);
  }
  expect(imageChanges("a: [", "a: [")).toBeUndefined();
  expect(imageChanges(file, file)).toBeUndefined();
});
