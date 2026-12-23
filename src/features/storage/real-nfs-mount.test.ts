// Runs the commands that the page of a folder over NFS shows, as root and on a machine with systemd, with
// MACHINE_TEST=1. It adds lines to /etc/fstab for as long as it runs.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { nfsMount } from "./nfs-mount.ts";

const folder = "/srv/sdtest-nfs";
const exportsFile = "/etc/exports.d/sdtest.exports";
const fstab = "/etc/fstab";

/** What a shell answers, with what systemd says about it when it fails. */
function sh(command: string): string {
  const { exitCode, stdout, stderr } = Bun.spawnSync(["bash", "-c", command]);
  if (exitCode === 0) return stdout.toString().trim();
  const journal = Bun.spawnSync([
    ...["journalctl", "--no-pager", "--output=cat", "--lines=40"],
  ]);
  throw new Error(`${command}\n${stderr}\n${journal.stdout}`);
}

const hasSystemd = () =>
  readFileSync("/proc/1/comm", "utf8").trim() === "systemd";

describe.skipIf(!process.env.MACHINE_TEST || !hasSystemd())(
  "a Linux desktop",
  () => {
    let before: string;
    const mounts = ["opened", "new"].map((name) =>
      nfsMount({ address: "127.0.0.1", path: `${folder}/sdtest-${name}` }),
    );

    beforeAll(() => {
      before = readFileSync(fstab, "utf8");
      // The computers of GitHub have a line for /mnt with a disk that isn't there, and systemd opens
      // nothing below a folder that is missing.
      sh(`findmnt /mnt || sed -i -E '\\#^\\S+\\s+/mnt\\s#d' ${fstab}`);
      sh(`mkdir -p ${folder}/sdtest-{opened,new} /etc/exports.d
        for name in opened new; do echo "in $name" > ${folder}/sdtest-$name/file.txt; done`);
      const lines = ["opened", "new"].map(
        (name) => `"${folder}/sdtest-${name}" 127.0.0.1(rw,no_subtree_check)\n`,
      );
      writeFileSync(exportsFile, lines.join(""));
      sh("systemctl start nfs-server; exportfs -ra");
    });

    afterAll(() => {
      writeFileSync(fstab, before);
      sh(`systemctl stop mnt-sdtest\\\\x2d{opened,new}.automount || true
        umount -q /mnt/sdtest-opened /mnt/sdtest-new || true
        rmdir /mnt/sdtest-opened /mnt/sdtest-new
        systemctl daemon-reload; rm -rf ${exportsFile} ${folder}; exportfs -ra`);
    });

    test("opens a folder, and then has it after every start", () => {
      const [opened] = mounts;
      sh(opened!.once);
      expect(sh("cat /mnt/sdtest-opened/file.txt")).toBe("in opened");
      appendFileSync(fstab, `${opened!.desktop}\n`);
      sh(opened!.afterwards);
      // The one that opens by itself has taken its place, so nothing without a limit is left.
      expect(sh("cat /mnt/sdtest-opened/file.txt")).toBe("in opened");
      expect(sh("findmnt -no FSTYPE /mnt/sdtest-opened")).toBe("autofs\nnfs4");
      expect(sh("findmnt -t nfs4 -no OPTIONS /mnt/sdtest-opened")).toContain(
        "softerr",
      );
    });

    test("takes the line also when nothing was open before", () => {
      const [, next] = mounts;
      sh("mkdir -p /mnt/sdtest-new");
      appendFileSync(fstab, `${next!.server}\n`);
      sh(next!.afterwards);
      expect(sh("cat /mnt/sdtest-new/file.txt")).toBe("in new");
      // Somebody follows the steps once more.
      sh(next!.afterwards);
      expect(sh("cat /mnt/sdtest-new/file.txt")).toBe("in new");
    });
  },
);
