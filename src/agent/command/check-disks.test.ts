import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkDisks } from "./check-disks.ts";

let folder = "";
beforeAll(() => {
  folder = mkdtempSync(join(tmpdir(), "check-disks-"));
  for (const uuid of ["0b2a-7a52", "1234-ABCD"]) {
    writeFileSync(join(folder, `disk-${uuid}`), Buffer.alloc(512));
    symlinkSync(`disk-${uuid}`, join(folder, uuid));
  }
});
afterAll(() => rmSync(folder, { recursive: true }));

async function check(disks: object[], json = false) {
  const out: string[] = [];
  const programs = new Set<string>();
  const code = await checkDisks({
    ...{ json, temporary: join(folder, "tmp"), links: folder },
    terminal: {
      out: (text) => out.push(text),
      error: (text) => out.push(text),
    },
    async run([program = "", ...words]) {
      programs.add(program);
      const isExfat = words.at(-1)?.includes("1234-ABCD");
      const answers: Record<string, string> = {
        lsblk: JSON.stringify({ blockdevices: disks }),
        blkid: isExfat ? "exfat\n" : "ext4\n",
      };
      return { code: 0, out: answers[program] ?? "", error: "" };
    },
  });
  // Nothing is mounted, and nothing is changed.
  expect([...programs]).not.toContain("mount");
  return { code, out };
}
const disk = (uuid: string, fstype: string, label: string) => ({
  ...{ uuid, fstype, label, tran: "usb", size: 2e12, mountpoints: [null] },
});

test("says of each disk whether backups can go there", async () => {
  const good = disk("0b2a-7a52", "ext4", "Backups");
  expect(await check([good])).toEqual({
    code: 0,
    out: ['Checking "Backups", 2 TB', '"Backups" is good for backups.'],
  });
  const all = await check([good, disk("1234-ABCD", "exfat", "Films")]);
  expect(all.code).toBe(1);
  expect(all.out.at(-1)).toStartWith('The disk "Films" has errors.');
  const { out } = await check([good], true);
  expect(JSON.parse(out[0]!)).toEqual([
    { uuid: "0b2a-7a52", name: "Backups", isGood: true },
  ]);
});

test("says when there is none", async () => {
  expect(await check([disk("5555-1111", "ntfs", "Windows")])).toMatchObject({
    code: 1,
  });
});
