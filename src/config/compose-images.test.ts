import { expect, test } from "bun:test";
import { describeStep, putImages, takeImagesBack } from "./compose-images.ts";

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
/** What the one line with this version becomes. */
const change = (service: string, before: string, image: string) => [
  { service, before, image },
];
const film = (version: string) => `jellyfin/jellyfin:${version}`;

test("only the line of the version changes", () => {
  expect(
    putImages(file, change("jellyfin", film("10.11.4"), film("10.11.5"))),
  ).toBe(file.replace("10.11.4 #", "10.11.5 #"));
  const database = "registry.example.com:5000/postgres";
  expect(
    putImages(
      file,
      change("database", `${database}:17.2-alpine`, `${database}:17.3-alpine`),
    ),
  ).toBe(file.replace("17.2-alpine", "17.3-alpine"));
  // Somebody has put another one there since.
  expect(
    putImages(file, change("jellyfin", film("10.11.3"), film("10.11.5"))),
  ).toBeUndefined();
});

test("an image in a shared section counts for the services that use it", () => {
  const shared = (version: string) => `x-app: &app
  image: example/app:${version}
services:
  web:
    <<: *app
  worker:
    <<: *app
`;
  const [before, image] = ["example/app:1.0", "example/app:1.1"];
  const both = [
    { service: "web", before, image },
    { service: "worker", before, image },
  ];
  expect(putImages(shared("1.0"), both)).toBe(shared("1.1"));
  // One of them alone can't move, because the line is for both.
  expect(putImages(shared("1.0"), both.slice(0, 1))).toBeUndefined();
});

test("a name is found however it is written, and nothing else may change", () => {
  const change = [{ service: "web", before: "x:1.0", image: "x:1.1" }];
  const written = (line: string) => `services:\n  web:\n    ${line}\n`;
  for (const line of [
    "image: &i x:1.0",
    "'image': 'x:1.0'",
    '"image" : "x:1.0"',
    "image : x:1.0 # not x:1.0.5",
    "image: x:1.0\n    command: echo x:1.0",
    "image: >-\n      x:1.0",
  ]) {
    expect(putImages(written(line), change)).toBe(
      written(line.replace("x:1.0", "x:1.1")),
    );
  }
  const flow =
    "services: { web: { image: 'x:1.0' }, other: { image: x:1.0.5 } }";
  expect(putImages(flow, change)).toBe(flow.replace("1.0'", "1.1'"));
  // Here the same name is also something else, and that would change too.
  const shared = "x-image: &i x:1.0\nservices:\n  web:\n    image: *i\n";
  expect(putImages(shared, change)).toBe(shared.replace("1.0", "1.1"));
  expect(putImages(`${shared}    command: [*i]\n`, change)).toBeUndefined();
  expect(putImages(written("image: x:$V"), change)).toBeUndefined();
});

test("an update is taken back line by line, and nothing else changes", () => {
  const updated = file
    .replace("10.11.4 #", "10.11.5 #")
    .replace("# Films", "# Films and series");
  const changes = change("jellyfin", film("10.11.4"), film("10.11.5"));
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

test("two versions are named by what tells them apart", () => {
  const digest = (letter: string) => `@sha256:${letter.repeat(64)}`;
  const step = (before: string, image: string) =>
    describeStep({ service: "web", before, image });
  expect(step(`x:1.0${digest("a")}`, `x:1.1${digest("b")}`)).toEqual({
    ...{ from: "1.0", to: "1.1" },
  });
  expect(step(`x:1.0${digest("a")}`, `x:1.0${digest("b")}`)).toEqual({
    ...{ from: "1.0 (aaaaaaa)", to: "1.0 (bbbbbbb)" },
  });
  expect(step("x", "x:1.0")).toEqual({ from: "latest", to: "1.0" });
  const names = { from: "34.0.2", to: "35.0.1" };
  const [before, image] = [`x:latest${digest("a")}`, `x:latest${digest("b")}`];
  expect(describeStep({ service: "web", before, image, names })).toEqual({
    ...{ from: "latest (34.0.2)", to: "latest (35.0.1)" },
  });
});
