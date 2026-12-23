import { expect, test } from "bun:test";
import type { BackupEntry, Backups } from "./backups/types.ts";
import { MachineBackups } from "./machine-backups.ts";
import { largestMessage, parseAgentMessage } from "./protocol.ts";

/** Backups with one folder in them. */
const withFolder = (entries: BackupEntry[]) =>
  new MachineBackups({
    ...{ root: "/nowhere", machine: "home", tell() {} },
    run: async () => ({ code: 0, out: "", error: "" }),
    makeBackups: () => ({ browse: async () => entries }) as unknown as Backups,
    seal: () => {
      throw new Error("Nobody needs this here.");
    },
  });
const request = {
  ...{ kind: "browse-backup" as const, target: "Drive" },
  ...{ backup: "0000abcd", path: "" },
};

test.each(['"', "\\", "雪", "a"])(
  "a folder full of names with %s fits into one message",
  async (letter) => {
    const all = Array.from({ length: 5000 }, (_, i) => ({
      ...{ name: `${i}`.padEnd(255, letter), kind: "file" as const, bytes: i },
    }));
    const listed = await withFolder(all).browse(request);
    expect(listed.isCut).toBe(true);
    expect(listed.entries.length).toBeGreaterThan(200);
    const message = { type: "backup-entries", id: "x".repeat(64), listed };
    parseAgentMessage(message);
    const size = Buffer.byteLength(JSON.stringify(JSON.stringify(message)));
    expect(size).toBeLessThan(largestMessage - 200);
  },
);

test("a usual folder isn't cut", async () => {
  const entries = [{ name: "notes.md", kind: "file" as const, bytes: 3 }];
  expect(await withFolder(entries).browse(request)).toEqual({ entries });
});
