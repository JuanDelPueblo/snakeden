import { expect, test } from "bun:test";
import { dirname } from "node:path";
import type { ResolvedProject, ResolvedService } from "../docker/types.ts";
import { checkConflicts, checkProject } from "./check-project.ts";
import { layoutOf } from "./layout.ts";

const layout = layoutOf("/mnt/tank/apps/snakeden");

const project = (
  service: Partial<ResolvedService> = {},
  more: Partial<ResolvedProject> = {},
): ResolvedProject => ({
  ...{ name: "wiki", volumes: [], files: [] },
  services: [
    {
      ...{ name: "web", image: "wiki:1.0", builds: false, profiles: [] },
      ...{ copies: 1, isAwaitedToEnd: false, mounts: [], ports: [] },
      ...service,
    },
  ],
  ...more,
});
const check = (...parts: Parameters<typeof project>) =>
  checkProject(project(...parts), layout, layout.app("wiki"), [
    { in: "APP_DATA", path: "db" },
  ]);
const mount = (source: string, readOnly = false) => ({
  mounts: [{ type: "bind", source, target: "/x", readOnly }],
});

test("whatever the checks have missed, some things are never done", () => {
  const { root, traefik } = layout;
  check();
  check(mount("/mnt/films"));
  check(mount(`${root}/apps/wiki/db`));
  check(mount(traefik, true));

  for (const source of [
    ...[traefik, root, `${root}/apps/other`, `${root}/apps/wiki/../other`],
    ...[`${root}/secrets/other/key`, `${root}/apps/wiki.next`],
  ]) {
    expect(() => check(mount(source)), source).toThrow("belongs to SnakeDen");
  }
  expect(() => check(mount(dirname(root), true))).toThrow(
    "has the folder of SnakeDen in it",
  );
  expect(() => check(mount(`${root}/apps/wiki/more`))).toThrow("didn't see");
  expect(() => check(mount(`${root}/deployed/wiki.next/x`))).toThrow(
    "mounts ./x, but Git doesn't have it",
  );
  expect(() => check({}, { files: [`${root}/secrets/wiki.next/x`] })).toThrow(
    "mounts secrets/x, but",
  );
  expect(() => check({}, { volumes: ["data"] })).toThrow("The volume data");
  const volume = { type: "volume", target: "/data", readOnly: false };
  expect(() => check({ mounts: [volume] })).toThrow("keeps data in /data");
  expect(() => check({ builds: true })).toThrow("Use a finished image");
  expect(() => check({ image: undefined })).toThrow("has no image");
  expect(() => check({ profiles: ["job"] })).toThrow("would run");
});

test("finds others that have the same port or name", () => {
  const ports = [{ address: "192.0.2.1", port: 53, protocol: "udp" }];
  const others = (port: object, name = "films-web-1") => [
    {
      ...{ name, project: "films" },
      ports: [{ port: 53, protocol: "udp", ...port }],
    },
  ];
  const conflicts = (...list: ReturnType<typeof others>) =>
    checkConflicts(project({ ports }), list);
  conflicts();
  conflicts(
    ...others({ protocol: "tcp" }),
    ...others({ address: "192.0.2.2" }),
  );
  expect(() => conflicts(...others({}))).toThrow("films already uses port 53");
  expect(() => conflicts(...others({ port: 1 }, "wiki-web-1"))).toThrow(
    "already has the name wiki-web-1",
  );
  // What is there of the app itself goes away first.
  const own = others({}).map((one) => ({ ...one, project: "wiki" }));
  checkConflicts(project({ ports }), own);
});
