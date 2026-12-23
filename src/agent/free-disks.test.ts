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
