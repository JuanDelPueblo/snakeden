import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { $ } from "bun";
import { DebianVm } from "./debian-vm.ts";

// Backups on disks that are pulled out, damaged and filled, and copies of the disks of VMs, all on a real
// Debian with ZFS. Each test runs in the VM, because Linux has to see the disks come and go:
//
//   DEBIAN_MACHINE_TEST=disks bun test src/debian-disks.hosts.test.ts
//
// src/debian-vm.ts says what it needs.

const minute = 60_000;
const place = "/var/lib/snakeden/disks-test";
const bun = `${place}/bin/bun`;
// The version and the sum are those of src/agent/install.sh.
const script = readFileSync(join(import.meta.dir, "agent/install.sh"), "utf8");
const sops = /^sops=(\S+)$/m.exec(script)![1]!;
const sopsSum = /^sops_x64=(\w+)$/m.exec(script)![1]!;

describe.skipIf(process.env.DEBIAN_MACHINE_TEST !== "disks")(
  "disks that somebody pulls out, and copies of VMs",
  () => {
    const vm = new DebianVm({
      firstPort: 21_300,
      disks: { one: 4, two: 4 },
      usb: { films: 3, pulled: 3, windows: 1 },
    });
    beforeAll(async () => {
      await vm.create();
      await vm.powerOn();
      const { DEBIAN_PROXY } = process.env;
      if (DEBIAN_PROXY) {
        await vm.on(
          `echo 'Acquire::http::Proxy "${DEBIAN_PROXY}";' > /etc/apt/apt.conf.d/99proxy`,
        );
      }
      await vm.bringChild();
      const toml = 'pools = ["tank", "vault"]\n';
      const { failed } = await vm.child<{ failed: unknown[] }>("apply", {
        toml,
        ms: 25 * minute,
      });
      expect(failed).toEqual([]);
      await vm.on(
        `set -e
        DEBIAN_FRONTEND=noninteractive apt-get install -yq --no-install-recommends age btrfs-progs curl exfatprogs git ntfs-3g restic >/dev/null
        curl -fsSL --retry 5 --output /usr/local/bin/sops ${sops}.amd64
        echo '${sopsSum}  /usr/local/bin/sops' | sha256sum --check --quiet
        chmod 755 /usr/local/bin/sops
        zpool create -R /mnt -O mountpoint=/tank -O xattr=sa -O acltype=posix tank /dev/disk/by-id/virtio-one
        zpool create -R /mnt -O mountpoint=/vault vault /dev/disk/by-id/virtio-two
        zfs create tank/photos
        mkdir -p ${place}/bin ${place}/tmp`,
        "",
        15 * minute,
      );
      await vm.on(
        `cat > ${bun}; chmod 700 ${bun}`,
        readFileSync(process.execPath),
      );
      const top = join(import.meta.dir, "..");
      const files =
        await $`tar --create --gzip --directory ${top} --dereference package.json tsconfig.json src templates node_modules`.arrayBuffer();
      await vm.on(
        `tar --extract --gzip --no-same-owner --directory ${place}`,
        new Uint8Array(files),
        10 * minute,
      );
      // A disk from a Windows PC.
      await vm.on(
        `set -e; cd ${place}; cat > windows.ts; ${bun} windows.ts`,
        `import { partition, UsbDisk } from "./src/test-usb.ts";
import { sh } from "./src/agent/backups/test-lab.ts";
const usb = new UsbDisk("${vm.usbMonitor}", "windows");
const part = partition(await usb.plugIn({ isBlank: true }));
sh(["mkntfs", "--quick", "--quiet", "--label", "Windows", part]);
sh(["sync"]);
await usb.pullOut();
`,
      );
    }, 60 * minute);
    afterAll(() => vm.remove());

    /** Runs one test in the VM as the service would run, and answers with what it says. */
    async function inVm(
      file: string,
      env: Record<string, string>,
      ms: number,
    ): Promise<string> {
      const variables = Object.entries({
        HOME: "/root",
        TMPDIR: `${place}/tmp`,
        USB_MONITOR: vm.usbMonitor,
        ...env,
      }).map(([name, value]) => `-E ${name}=${value}`);
      const { code, out } = await vm.attempt(
        `systemd-run --quiet --wait --pipe --collect -p UMask=0077 -p WorkingDirectory=${place} ${variables.join(" ")} ${bun} test ${file} 2>&1`,
        "",
        ms,
      );
      if (code !== 0) {
        const { out: kernel } = await vm.attempt("dmesg | tail -60");
        throw new Error(
          `${file} ended with ${code}\n${out.slice(-20_000)}\n${kernel}`,
        );
      }
      // A test that skips itself proves nothing.
      expect(out).toMatch(/^ *[1-9]\d* pass$/m);
      expect(out).not.toMatch(/^ *[1-9]\d* skip$/m);
      const results = out.split("\n").filter((line) => /^RESULT/.test(line));
      console.log(results.join("\n"));
      return out;
    }

    test(
      "backups go to a disk with exFAT that is pulled out, damaged and filled",
      async () => {
        const env = { USB_FOLDER: "/mnt/tank/photos" };
        await inVm("src/whole-system.usb-disk.test.ts", env, 40 * minute);
        // Both disks are still plugged in. It ends with 1, because one of them can't have backups.
        const { code, out } = await vm.attempt(
          `cd ${place} && ${bun} src/agent/main.ts check-disks`,
        );
        expect(out).toMatch(/The disk "My Films" with .* is good for backups/);
        expect(out).toContain('The disk "Windows" has a format that backups');
        expect(code).toBe(1);
      },
      45 * minute,
    );

    test(
      "a disk seldom has errors after it was pulled out",
      () =>
        inVm(
          "src/agent/backups/usb-pulls.test.ts",
          { USB_PULLS: "60" },
          30 * minute,
        ).then(() => {}),
      35 * minute,
    );

    test(
      "the disk of a VM is copied to another pool, and both copies can be restored",
      async () => {
        const out = await inVm(
          "src/agent/backups/vm-copies.real.test.ts",
          { VM_COPY_TEST: "1" },
          15 * minute,
        );
        expect(out).toContain("RESULT real VM copy:");
      },
      20 * minute,
    );
  },
);
