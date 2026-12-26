import { expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../run.ts";
import { sh, until } from "./test-lab.ts";
import { copyProperty, VmCopies } from "./vm-copies.ts";
import { Zfs } from "./zfs.ts";

// image/test/prove-usb.sh supplies two disposable pools inside the guest.
test.skipIf(process.env.VM_COPY_TEST !== "1")(
  "a second VM disk copy is incremental and both versions restore to new volumes",
  async () => {
    const folder = mkdtempSync(join(tmpdir(), "vm-copies-"));
    const label = `vm-test-${crypto.randomUUID()}`;
    const vm = {
      name: "dev",
      disk: `tank/${label}/dev`,
      to: `vault/${label}`,
      keep: 2,
    };
    const destination = `${vm.to}/${vm.name}`;
    const zfs = new Zfs(run);
    const device = (volume: string) => `/dev/zvol/${volume}`;
    const wait = (volume: string) =>
      until(device(volume), () => existsSync(device(volume)), 30_000);
    const sends: string[] = [];
    const copies = new VmCopies((command, options) => {
      const line = command.at(-1)!;
      if (line.includes("'send'")) sends.push(line);
      return run(command, options);
    });
    const file = (name: string) => join(folder, name);
    const save = async (name: string) => {
      sh([
        "dd",
        `if=${file(name)}`,
        `of=${device(vm.disk)}`,
        "bs=1M",
        "conv=fsync,notrunc",
        "status=none",
      ]);
      await copies.copy(vm, () => {});
      await wait(destination);
      const marks = await zfs.marksOf(vm.disk);
      expect(marks).toHaveLength(1);
      const mark = marks![0]!;
      expect(mark.isBookmark).toBe(true);
      expect((await zfs.marksOf(destination))?.at(-1)?.guid).toBe(mark.guid);
      return mark.name;
    };
    const check = (volume: string, name: string) => {
      sh([
        "dd",
        `if=${device(volume)}`,
        `of=${file("read")}`,
        "bs=1M",
        "count=8",
        "iflag=fullblock",
        "status=none",
      ]);
      expect(readFileSync(file("read")).equals(readFileSync(file(name)))).toBe(
        true,
      );
    };
    try {
      sh(["zfs", "create", "-o", "canmount=off", `tank/${label}`]);
      sh(["zfs", "create", "-s", "-V", "64M", vm.disk]);
      await wait(vm.disk);
      const data = Buffer.alloc(8 * 1024 * 1024, 0x41);
      writeFileSync(file("first"), data);
      data.fill(0x42, 0, 1024 * 1024);
      writeFileSync(file("second"), data);
      const first = await save("first");
      check(destination, "first");
      const second = await save("second");
      expect(sends).toHaveLength(2);
      expect(sends[1]).toContain(`'-i' '${vm.disk}#${first}'`);
      expect(await zfs.property(destination, "readonly")).toBe("on");
      expect(await zfs.property(destination, copyProperty)).toBe(vm.disk);
      for (const [name, snapshot] of Object.entries({ first, second })) {
        const restored = `tank/${label}/restored-${name}`;
        // A full send to a new name, as in the recovery guide. No forced receive.
        sh([
          "bash",
          "-o",
          "pipefail",
          "-c",
          'zfs send "$1" | zfs receive "$2"',
          "restore",
          `${destination}@${snapshot}`,
          restored,
        ]);
        await wait(restored);
        expect(await zfs.property(restored, "readonly")).toBe("off");
        check(restored, name);
      }
      check(vm.disk, "second");
      check(destination, "second");
      expect(await zfs.marksOf(destination)).toHaveLength(2);
      console.log(
        "RESULT real VM copy: both snapshots restored to new volumes",
      );
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  },
  180_000,
);
