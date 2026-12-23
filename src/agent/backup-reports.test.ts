import { expect, spyOn, test } from "bun:test";
import { fitBackups } from "./backup-reports.ts";
import { inside, item } from "./backup-shapes.ts";
import type { BackupsReport } from "./backups/types.ts";
import { parseRequest } from "./protocol.ts";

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
