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

test("VM copies are cut to a safe number and fit into one message", async () => {
  const copies = Array.from({ length: 1500 }, (_, i) => ({
    name: "snakeden-copy-20260105T030000Z",
    guid: `${i + 1}`,
    at: "2026-01-05T03:00:00.000Z",
  }));
  const backups = new MachineBackups({
    ...{ root: "/nowhere", machine: "home", tell() {} },
    run: async () => ({ code: 0, out: "", error: "" }),
    makeBackups: () =>
      ({
        listVmCopies: async () => ({
          disk: "tank/vms/dev",
          to: "vault/vms",
          copies,
        }),
      }) as unknown as Backups,
    seal: () => {
      throw new Error("Nobody needs this here.");
    },
  });
  const listed = await backups.listVmCopies({
    kind: "list-vm-copies",
    vm: "dev",
  });
  expect(listed.copies).toHaveLength(1000);
  expect(listed.copies[0]).toEqual(copies[0]!);
  const message = { type: "vm-copies", id: "x".repeat(64), listed };
  parseAgentMessage(message);
  const size = Buffer.byteLength(JSON.stringify(JSON.stringify(message)));
  expect(size).toBeLessThan(largestMessage - 200);
});

test("a VM restore asks for the new disk and its copy", async () => {
  const calls: unknown[] = [];
  const backups = new MachineBackups({
    ...{ root: "/nowhere", machine: "home", tell() {} },
    run: async () => ({ code: 0, out: "", error: "" }),
    makeBackups: () =>
      ({
        restoreVmCopy: async (
          vm: string,
          from: {
            source: string;
            to: string;
            snapshot: string;
            guid: string;
            disk: string;
          },
          step: (title: string) => void,
        ) => {
          calls.push({ vm, from });
          step("Restoring the disk");
        },
      }) as unknown as Backups,
    seal: () => {
      throw new Error("Nobody needs this here.");
    },
  });
  const steps: string[] = [];
  const restore = {
    ...{ kind: "restore-vm-copy" as const, vm: "dev" },
    ...{
      source: "tank/vms/dev",
      to: "vault/vms",
      snapshot: "snakeden-copy-20260105T030000Z",
      guid: "42",
    },
    disk: "tank/vms/dev-new",
  };
  await backups.restoreVmCopy(restore, (title) => steps.push(title));
  expect(steps).toEqual(["Restoring the disk"]);
  const { vm, ...from } = restore;
  expect(calls).toEqual([{ vm, from }]);
});
