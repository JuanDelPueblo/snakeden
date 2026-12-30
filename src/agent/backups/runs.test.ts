import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BackupTarget } from "../../config/backup.ts";
import type { Freezer } from "./frozen.ts";
import { backupLayoutOf, itemOf } from "./layout.ts";
import type { Restic } from "./restic.ts";
import { runBackup, type Stopped } from "./runs.ts";
import { BackupState } from "./state.ts";
import { BackupProblem, type Item, type ItemRun } from "./types.ts";

let folder: string;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "runs-"));
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

const items: Item[] = [
  { kind: "app", app: "one" },
  { kind: "app", app: "two" },
];
const target = {
  ...{ name: "Drive", kind: "rclone", path: "drive:a" },
  ...{ schedule: "0 3 * * *", keep: { daily: 7, weekly: 4, monthly: 6 } },
} as BackupTarget;

/**
 * Runs a backup of two apps with a pretend restic. `seen` has where they are at each moment that a test
 * looks at: at each upload, and at the check.
 */
async function backUp({
  fails = () => false,
  isDamaged = false,
  stopsAt,
}: {
  fails?: (app: string, attempt: number) => boolean;
  isDamaged?: boolean;
  stopsAt?: string;
} = {}) {
  const progress = new Map<string, ItemRun>();
  const seen: string[] = [];
  const look = (where: string) => {
    const all = [...progress].map(([tag, { state, percent }]) => {
      const item = itemOf(tag)!;
      const name = item.kind === "app" ? item.app : item.kind;
      return `${name} ${state}${percent === undefined ? "" : ` ${percent}`}`;
    });
    seen.push(`${where}: ${all.join(", ")}`);
  };
  const attempts = new Map<string, number>();
  const controller = new AbortController();
  let why: Stopped | undefined;
  const restic = {
    unlock: async () => {},
    backups: async () => [],
    async backUp(
      app: string,
      _paths: string[],
      _tag: string,
      _parent: string | undefined,
      onProgress: (part: number) => void,
    ) {
      const attempt = (attempts.get(app) ?? 0) + 1;
      attempts.set(app, attempt);
      look(`${app} begins`);
      onProgress(0.425);
      look(`${app} goes on`);
      if (app === stopsAt) {
        why = "person";
        controller.abort();
      }
      controller.signal.throwIfAborted();
      if (fails(app, attempt)) throw new BackupProblem("It didn't work.");
      return { id: app, bytes: 1, addedBytes: 1, files: 2, problems: [] };
    },
    async check() {
      look("check");
      return isDamaged ? "A file is gone." : undefined;
    },
    id: async () => "repository",
    forget: async () => {},
    prune: async () => look("tidying"),
    size: async () => 1,
  } as unknown as Restic;
  const freezer = {
    async freeze(item: Item) {
      controller.signal.throwIfAborted();
      const manifest = {
        ...{ at: new Date().toISOString(), content: { files: 1 } },
      };
      return { folder: item.kind === "app" ? item.app : "", manifest };
    },
    thaw: async () => {},
  } as unknown as Freezer;
  const state = new BackupState(backupLayoutOf(folder));
  const quiet = console.error;
  console.error = () => {};
  try {
    const result = await runBackup({
      ...{ target, items, slot: "drive", freezer, state, progress },
      open: async () => ({ restic, close: async () => {} }),
      signal: controller.signal,
      stopped: () => why,
      step: () => {},
    });
    const good = state.target("Drive").good.map(({ item }) => item);
    return { seen, result, progress, good };
  } finally {
    console.error = quiet;
  }
}

test("each app waits, is uploaded and waits for the check", async () => {
  const { seen, progress, good } = await backUp();
  expect(seen).toEqual([
    "one begins: one uploading, two waiting",
    "one goes on: one uploading 42, two waiting",
    "two begins: one uploaded, two uploading",
    "two goes on: one uploaded, two uploading 42",
    "check: one uploaded, two uploaded",
    // They count as good by now, so nothing is left to say.
    "tidying: ",
  ]);
  expect(progress.size).toBe(0);
  expect(good).toEqual(items);
});

test("a failed app waits for its second try", async () => {
  const { seen, result } = await backUp({
    fails: (app, attempt) => app === "one" && attempt === 1,
  });
  expect(seen).toContain("two begins: one waiting, two uploading");
  expect(seen).toContain("one begins: one uploading, two uploaded");
  expect(seen).toContain("check: one uploaded, two uploaded");
  expect(result.succeeded).toBe(true);
});

test("an app that fails twice is said to have failed", async () => {
  const { seen, progress, good } = await backUp({
    fails: (app) => app === "one",
  });
  expect(seen).toContain("check: one failed, two uploaded");
  expect(seen).toContain("tidying: one failed");
  expect(progress.size).toBe(0);
  expect(good).toEqual([items[1]!]);
});

test("a stopped run leaves nothing behind, and blames no app", async () => {
  const { seen, result, progress, good } = await backUp({ stopsAt: "two" });
  expect(seen.join()).not.toContain("failed");
  expect(result.succeeded).toBe(false);
  expect(progress.size).toBe(0);
  expect(good).toEqual([]);
});

test("nothing is good when the check fails", async () => {
  const { seen, result, progress, good } = await backUp({ isDamaged: true });
  expect(seen).toContain("check: one uploaded, two uploaded");
  expect(result.succeeded).toBe(false);
  expect(progress.size).toBe(0);
  expect(good).toEqual([]);
});
