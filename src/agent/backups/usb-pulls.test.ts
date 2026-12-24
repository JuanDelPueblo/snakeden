import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statfsSync,
  writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { linkOf, partition, UsbDisk } from "../../test-usb.ts";
import { run } from "../run.ts";
import { Disks } from "./disks.ts";
import { Restic } from "./restic.ts";
import { sh } from "./test-lab.ts";

// How often a disk has errors after somebody has pulled it out in the middle of a backup. exFAT has no
// journal, so that can't be never. Only in a virtual machine of QEMU, as root: image/test/prove-usb.sh
// starts it. USB_MONITOR is where QEMU listens. The drive "pulled" needs 3 GB. docs/backups.md has what was
// measured with a slower one.
const monitor = process.env.USB_MONITOR;
const pulls = Number(process.env.USB_PULLS ?? 0);
/** Until December 2026, none of 56 had errors. Without dirsync, it was all of them. */
const tooMany = Math.ceil(pulls * 0.08);
const size = 120_000_000;

describe.skipIf(!monitor || !pulls)("a disk on USB", () => {
  test(
    "seldom has errors after it was pulled out",
    async () => {
      const usb = new UsbDisk(monitor!, "pulled");
      const folder = mkdtempSync(join(tmpdir(), "pulls-"));
      const data = join(folder, "data");
      mkdirSync(data);
      const part = partition(await usb.plugIn({ isBlank: true }));
      sh(["mkfs.exfat", "-q", part]);
      const uuid = sh(["blkid", "-p", "-o", "value", "-s", "UUID", part]);
      const link = linkOf(uuid.trim());
      /** Linux makes the link anew whenever somebody has written to the disk by itself. */
      const isLinked = async () => {
        sh(["udevadm", "settle"]);
        while (!existsSync(link)) await Bun.sleep(20);
      };
      const pullOut = async () => {
        await usb.pullOut();
        while (existsSync(link)) await Bun.sleep(20);
      };
      const plugIn = async () => {
        await usb.plugIn();
        await isLinked();
      };
      const disks = new Disks({
        ...{ run, places: join(folder, "places") },
        temporary: join(folder, "tmp"),
      });
      const open = () =>
        disks.open(uuid.trim(), { name: "Pulled", mayWrite: true });
      const resticIn = (place: string, signal?: AbortSignal) =>
        new Restic({
          ...{ run, machine: "home", hostname: hostname() },
          access: {
            ...{ name: "Pulled", isRemote: false, hide: (text) => text },
            repository: join(place, "snakeden/home"),
            environment: { RESTIC_PASSWORD: "password", TMPDIR: folder },
          },
          ...(signal && { signal }),
        });

      await pullOut();
      await plugIn();

      let errors = 0;
      let wholeMs = 0;
      // The first one runs to its end, to see how long that takes.
      for (let round = 0; round <= pulls; round++) {
        let disk = await open().catch((error: Error) => error);
        if (disk instanceof Error) {
          expect(disk.message).toContain("has errors");
          errors++;
          // A person does this on another computer.
          Bun.spawnSync(["fsck.exfat", "-p", link]);
          await isLinked();
          disk = await open();
        }
        const { folder: place, close } = disk;
        // What an interrupted backup leaves behind would fill the disk.
        if (round % 15 === 0) {
          rmSync(join(place, "snakeden"), { recursive: true, force: true });
          await resticIn(place).init();
        }
        writeFileSync(join(data, "large"), randomBytes(size));
        const free = () => {
          const { bavail, bsize } = statfsSync(place);
          return bavail * bsize;
        };
        const before = free();
        const controller = new AbortController();
        const { signal } = controller;
        const started = performance.now();
        const going = resticIn(place, signal)
          .backUp(folder, ["data"], "app:large", undefined, () => {})
          .then(
            () => true,
            () => false,
          );
        if (round === 0) {
          expect(await going).toBe(true);
          wholeMs = performance.now() - started;
          await close();
          continue;
        }
        let isOver = false;
        void going.then(() => (isOver = true));
        while (before - free() < 5_000_000 && !isOver) await Bun.sleep(5);
        await Bun.sleep(Math.random() * wholeMs * 0.8);
        await pullOut();
        controller.abort();
        await going;
        await close(false).catch(() => {});
        await plugIn();
      }
      const last = await open().catch((error: Error) => error);
      if (last instanceof Error) errors++;
      else await last.close();
      await usb.pullOut();
      rmSync(folder, { recursive: true });
      const seconds = (wholeMs / 1000).toFixed(1);
      console.log(
        `RESULT pulled out ${pulls} times: ${errors} times with errors, at a backup of ${size / 1e6} MB in ${seconds} s`,
      );
      expect(errors).toBeLessThan(tooMany);
    },
    60 * 60_000,
  );
});
