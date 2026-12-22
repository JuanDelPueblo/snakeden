import { expect, test } from "bun:test";
import type { Resolved } from "./compose.ts";
import { container } from "./fake-docker.ts";
import { refuse } from "./update.ts";

const keys = {
  Type: "volume",
  Name: "keys",
  Source: "/var/lib",
  Destination: "/config/keys",
  RW: true,
};
const running = (mongo = "mongo:8.0.40", environment = {}) => [
  container("komodo-core-1", {
    image: "ghcr.io/moghtech/komodo-core:2.4.0",
    mounts: [keys],
  }),
  container("komodo-mongo-1", { image: mongo, environment }),
];
const file = (
  core: string,
  { periphery = core, mongo = "mongo:8.0.40" } = {},
): Resolved => ({
  name: "komodo",
  services: {
    core: { image: `ghcr.io/moghtech/komodo-core${core}` },
    periphery: { image: `ghcr.io/moghtech/komodo-periphery${periphery}` },
    mongo: { image: mongo },
  },
});
const refusal = (next: Resolved, containers = running()) =>
  refuse("komodo", containers, next, "2.4.0");

test("lets a newer Komodo and a newer patch of the database through", () => {
  expect(refusal(file(":2.4.1", { mongo: "mongo:8.0.41" }))).toBeUndefined();
  expect(refusal(file(":2.10.0"))).toBeUndefined();
  expect(refusal(file(":2"))).toBeUndefined();
  expect(refusal(file(":3.0.0@sha256:abc"))).toBeUndefined();
});

test.each([
  ["an older Komodo", file(":2.3.4"), "An older Komodo can't read its data"],
  ["an older one with a short tag", file(":2.3"), "An older Komodo"],
  [
    "different versions",
    file(":2.5.0", { periphery: ":2.4.0" }),
    "different versions in the config repo: 2.5.0 and 2.4.0",
  ],
  ["a tag without a version", file(":latest"), "instead of latest"],
  ["no Komodo", { name: "komodo", services: {} }, "has no Komodo in it"],
  [
    "another major version of the database",
    file(":2.5.0", { mongo: "mongo:9.0.1" }),
    "Another major version",
  ],
  [
    "a database without a version",
    file(":2.5.0", { mongo: "mongo" }),
    "Another major version",
  ],
  [
    "another database",
    file(":2.5.0", { mongo: "postgres:17" }),
    "another database for Komodo: postgres:17",
  ],
])("refuses %s", (_, next, message) => {
  expect(refusal(next)).toContain(message);
});

test("knows the major version of a database whose tag doesn't say it", () => {
  const next = file(":2.5.0", { mongo: "mongo:8.0.41" });
  const latest = (MONGO_VERSION: string) =>
    running("mongo:latest", { MONGO_VERSION });
  expect(refusal(next, latest("8.0.40"))).toBeUndefined();
  expect(refusal(next, latest("7.0.1"))).toContain("Another major version");
});

test("refuses when Komodo's database is somewhere else, because nobody could go back", () => {
  const [core] = running();
  expect(refusal(file(":2.4.1"), [core!])).toContain(
    "isn't in the same Compose project",
  );
});

test("refuses when an update would lose Komodo's key with its container", () => {
  const [core, mongo] = running();
  const without = { ...core!, Mounts: [] };
  expect(refusal(file(":2.4.1"), [without, mongo!])).toContain(
    "docker cp komodo-core-1:/config/keys",
  );
});

test("a machine that joined has only Periphery", () => {
  const only = (tag: string): Resolved => ({
    name: "komodo",
    services: {
      periphery: { image: `ghcr.io/moghtech/komodo-periphery:${tag}` },
    },
  });
  const periphery = container("komodo-periphery-1", {
    image: "ghcr.io/moghtech/komodo-periphery:2.4.0",
  });
  const check = (tag: string, containers = [periphery]) =>
    refuse("komodo", containers, only(tag), "2.4.0");
  expect(check("2.4.1")).toBeUndefined();
  expect(check("2.3.4")).toContain("An older Komodo");
  // A file without Core must not replace a whole Komodo.
  expect(check("2.4.1", [...running(), periphery])).toContain(
    "has no Komodo in it",
  );
});
