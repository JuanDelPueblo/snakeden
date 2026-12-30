import { expect, spyOn, test } from "bun:test";
import { fitBackups } from "./backup-reports.ts";
import { inside, item } from "./backup-shapes.ts";
import type { BackupsReport } from "./backups/types.ts";
import { parseAgentMessage, parseRequest } from "./protocol.ts";

const at = "2026-01-01T00:00:00.000Z";
const report = (change: Partial<BackupsReport> = {}): BackupsReport => ({
  ...{ targets: [], items: [], vms: [], ...change },
});
const rest = { hasPassword: true, disks: [] };

test("a report is cut to what the den takes", () => {
  const long = "x".repeat(5000);
  const { targets, items } = fitBackups(
    report({
      targets: [
        {
          ...{ name: "Drive", kind: "rclone", goodAt: at, bytes: 123_456_789 },
          busy: { step: long, startedAt: at },
          last: {
            ...{ id: "a", target: "Drive", startedAt: at, endedAt: at },
            ...{ succeeded: false, message: long, items: [] },
          },
          alerts: [{ kind: "late", text: long }],
        },
      ],
      items: [
        { item: { kind: "app", app: "wiki" }, name: "Wiki", backups: [] },
        { item: { kind: "app", app: "../x" }, name: "Bad", backups: [] },
      ].slice(0, 1) as BackupsReport["items"],
    }),
    rest,
  );
  expect(targets[0]).toMatchObject({
    ...{ bytes: 123_000_000, last: { endedAt: at, succeeded: false } },
  });
  expect(targets[0]!.alerts[0]!.text).toHaveLength(1000);
  expect(items).toHaveLength(1);
});

test("one strange entry doesn't hide the others", () => {
  const quiet = spyOn(console, "error").mockImplementation(() => {});
  const { items } = fitBackups(
    report({
      items: [
        { item: { kind: "app", app: "../x" }, name: "Bad", backups: [] },
        { item: { kind: "machine" }, name: "Home", backups: [] },
      ],
    }),
    rest,
  );
  quiet.mockRestore();
  expect(items.map(({ name }) => name)).toEqual(["Home"]);
});

test("a path never leads out of a backup, and a target is only a name", () => {
  expect(inside("photos/a b.jpg")).toBe("photos/a b.jpg");
  expect(inside("")).toBe("");
  for (const path of ["/etc", "a/../b", "..", "a//b", "a/", "./a", "a\0b"]) {
    expect(() => inside(path)).toThrow();
  }
  expect(() => item({ kind: "app", app: "a/b" })).toThrow();
  for (const target of ["../a", "a/b", "", "-x", "a\nb"]) {
    expect(() => parseRequest({ kind: "back-up", target })).toThrow();
  }
});

test("VM copy requests and answers are checked", () => {
  expect(parseRequest({ kind: "list-vm-copies", vm: "dev" })).toEqual({
    kind: "list-vm-copies",
    vm: "dev",
  });
  const restore = {
    ...{ kind: "restore-vm-copy" as const, vm: "dev" },
    ...{ source: "tank/vms/dev", to: "vault/vms", disk: "tank/vms/dev-new" },
    ...{ snapshot: "snakeden-copy-20260105T030000Z", guid: "123456" },
  };
  expect(parseRequest(restore)).toEqual(restore);
  for (const bad of [
    { vm: "../dev" },
    { source: "/tank/vms/dev" },
    { to: "vault" },
    { disk: "tank/vms/dev/../old" },
    { snapshot: "snakeden-copy-20260105T030000Z@x" },
    { snapshot: "by-hand" },
    { guid: "12a" },
    { guid: "" },
  ]) {
    expect(() => parseRequest({ ...restore, ...bad })).toThrow();
  }
  const copies = {
    disk: "tank/vms/dev",
    to: "vault/vms",
    copies: [
      {
        name: "snakeden-copy-20260105T030000Z",
        guid: "123456",
        at: at,
      },
    ],
  };
  expect(
    parseAgentMessage({ type: "vm-copies", id: "one", listed: copies }),
  ).toEqual({ type: "vm-copies", id: "one", listed: copies });
  for (const bad of [
    { ...copies, disk: "/tank/vms/dev" },
    { ...copies, to: "vault" },
    { ...copies, copies: [{ ...copies.copies[0], guid: "x" }] },
    { ...copies, copies: [{ ...copies.copies[0], name: "other" }] },
    { ...copies, copies: [{ ...copies.copies[0], at: "today" }] },
    { ...copies, copies: Array(1001).fill(copies.copies[0]) },
  ]) {
    expect(() =>
      parseAgentMessage({ type: "vm-copies", id: "one", listed: bad }),
    ).toThrow();
  }
  expect(
    parseAgentMessage({
      type: "job",
      job: { id: "one", kind: "restore-vm-copy", status: "running" },
    }),
  ).toMatchObject({ type: "job", job: { kind: "restore-vm-copy" } });
});

test("a report says where an item is in a run, and may leave that out", () => {
  const item = { kind: "machine" as const };
  const backups = [
    { target: "Drive", run: { state: "uploading" as const, percent: 42 } },
    { target: "Disk", at },
  ];
  const state = fitBackups(
    report({ items: [{ item, name: "Home", backups }] }),
    rest,
  );
  // An agent from before says nothing about runs.
  expect(state.items[0]!.backups).toEqual(backups);
});
