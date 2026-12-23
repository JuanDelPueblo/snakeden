import { expect, test } from "bun:test";
import { readFreeDisks } from "./free-disks.ts";

const part = (change: object) => ({
  ...{ uuid: "0b2a7a52-5d0c", fstype: "ext4", label: null, model: null },
  ...{ size: 4e12, hotplug: true, mountpoints: [null], ...change },
});

const read = (blockdevices: object[]) =>
  readFreeDisks(async () => ({
    ...{ code: 0, out: JSON.stringify({ blockdevices }), error: "" },
  }));

test("only what somebody has plugged in and nothing uses is offered", async () => {
  const disks = await read([
    {
      ...{ uuid: null, fstype: null, model: "Portable SSD ", hotplug: true },
      ...{ size: 4e12, mountpoints: [null] },
      children: [
        part({ label: "Backups" }),
        part({ uuid: "aaaa-1111" }),
        part({ uuid: "aaaa-2222", mountpoints: ["/run/media/usb"] }),
        part({ uuid: "aaaa-3333", fstype: "crypto_LUKS" }),
        part({ uuid: "aaaa-4444", fstype: "zfs_member" }),
      ],
    },
    part({ uuid: "aaaa-5555", hotplug: false, label: "system" }),
    part({ uuid: "aaaa-6666", hotplug: "1", size: "1000", fstype: "xfs" }),
  ]);
  expect(disks).toEqual([
    { uuid: "0b2a7a52-5d0c", name: "Backups", sizeBytes: 4e12 },
    { uuid: "aaaa-1111", name: "Portable SSD", sizeBytes: 4e12 },
    { uuid: "aaaa-6666", name: "Disk without a name", sizeBytes: 1000 },
  ]);
});

test("a disk on USB is offered whatever the computer says about its port", async () => {
  const disks = await read([
    {
      ...{ model: "Portable HDD", hotplug: false, rm: false, tran: "usb" },
      children: [
        part({
          ...{ uuid: "67E3-17ED", fstype: "vfat", label: "EFI" },
          ...{ parttype: "c12a7328-f81f-11d2-ba4b-00a0c93ec93b" },
        }),
        part({ uuid: "5678-0123", fstype: "vfat", parttype: "0xef" }),
        part({
          ...{ uuid: "1234-ABCD", fstype: "exfat", label: "My Films" },
          ...{ hotplug: false, rm: false, tran: null },
        }),
        part({ uuid: "0123456789ABCDEF", fstype: "ntfs", hotplug: false }),
      ],
    },
    {
      ...{ model: "Built in", hotplug: false, rm: false, tran: "sata" },
      children: [part({ uuid: "bbbb-1111", hotplug: false })],
    },
  ]);
  expect(disks).toEqual([
    { uuid: "1234-ABCD", name: "My Films", sizeBytes: 4e12 },
  ]);
});
