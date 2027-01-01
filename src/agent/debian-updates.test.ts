import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { debianUpdater } from "./debian-updates.ts";
import type { Run } from "./run.ts";

const start = Date.parse("2026-12-20T10:00:00.000Z");
const day = 24 * 60 * 60_000;

let root: string;
let now: number;
let commands: string[];
let answer: { code: number; out: string; error: string };
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "debian-updates-"));
  now = start;
  commands = [];
  script = {};
  answer = { code: 0, out: waiting, error: "" };
  put("var/lib/apt/lists/deb.debian.org_debian_dists_trixie_InRelease");
  put("var/lib/dpkg/status");
  touch("var/lib/apt/lists", start);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function put(path: string, content = "") {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}
const touch = (path: string, at: number) =>
  utimesSync(join(root, path), at / 1000, at / 1000);

// What apt says on Debian 13.
const waiting = `NOTE: This is only a simulation!
      apt-get needs root privileges for real execution.
      Keep also in mind that locking is deactivated,
      so don't depend on the relevance to the real current situation!
Reading package lists...
Building dependency tree...
Reading state information...
Calculating upgrade...
The following packages have been kept back:
  bash tzdata
The following NEW packages will be installed:
  linux-image-6.12.74+deb13-amd64
The following packages will be upgraded:
  base-files bsdutils
2 upgraded, 1 newly installed, 0 to remove and 2 not upgraded.
Inst base-files [13.8] (13.8+deb13u8 Debian:13.8/stable [amd64])
Conf base-files (13.8+deb13u8 Debian:13.8/stable [amd64])
Inst bsdutils [1:2.41-5] (1:2.41.5-0+deb13u1 Debian:13.8/stable, Debian-Security:13/stable-security [amd64])
Inst linux-image-6.12.74+deb13-amd64 (6.12.74-1 Debian-Security:13/stable-security [amd64])
Conf bsdutils (1:2.41.5-0+deb13u1 Debian:13.8/stable, Debian-Security:13/stable-security [amd64])
`;

/** What the script says that keeps older systems and knows the kernels. */
let script: Record<string, string>;
const run: Run = async (command) => {
  const words = command.join(" ");
  if (words.includes("snakeden/system")) {
    const [, ...rest] = command;
    commands.push(rest.join(" "));
    return { code: 0, out: script[rest[0]!] ?? "", error: "" };
  }
  commands.push(words);
  return answer;
};
const updater = (installUpdates?: () => Promise<void>) =>
  debianUpdater({
    ...{ run, root, now: () => now },
    ...(installUpdates && { changer: { installUpdates } }),
  });

test("tells what waits, with security updates first, and only simulates", async () => {
  expect(await updater().findUpdates(false)).toEqual({
    checkedAt: "2026-12-20T10:00:00.000Z",
    debian: {
      id: expect.any(String),
      waiting: [
        {
          name: "bsdutils",
          from: "1:2.41-5",
          to: "1:2.41.5-0+deb13u1",
          isSecurity: true,
        },
        { name: "base-files", from: "13.8", to: "13.8+deb13u8" },
      ],
      count: 2,
      held: ["bash", "tzdata"],
    },
  });
  expect(commands).toEqual([
    "apt-get --simulate --with-new-pkgs -o Dir::Cache::pkgcache= -o Dir::Cache::srcpkgcache= upgrade",
  ]);
});

test("asks apt only when something changed, or when somebody wants to know", async () => {
  const own = updater();
  await own.findUpdates(false);
  await own.findUpdates(false);
  expect(commands).toHaveLength(1);
  await own.findUpdates(true);
  expect(commands).toHaveLength(2);
  touch("var/lib/dpkg/status", start - 1000);
  await own.findUpdates(false);
  expect(commands).toHaveLength(3);
  now += 2 * 60 * 60_000;
  await own.findUpdates(false);
  expect(commands).toHaveLength(4);
});

test("never says that all is current when it doesn't know", async () => {
  const own = updater();
  const problem = async (error: string) => {
    answer = { code: 100, out: "", error };
    const found = await own.findUpdates(true);
    expect(found.debian).toBeUndefined();
    expect(found.checkedAt).toBeUndefined();
    return found.problem;
  };
  expect(
    await problem(
      "E: Could not get lock /var/lib/dpkg/lock-frontend. It is held by process 412 (apt-get)\nE: Unable to acquire the dpkg frontend lock (/var/lib/dpkg/lock-frontend), is another process using it?\n",
    ),
  ).toStartWith("Another program is installing packages now.");
  expect(
    await problem(
      "E: dpkg was interrupted, you must manually run 'dpkg --configure -a' to correct the problem.\n",
    ),
  ).toContain("was interrupted");
  expect(
    await problem(
      "E: Malformed entry 1 in list file /etc/apt/sources.list (Suite)\nE: The list of sources could not be read.\n",
    ),
  ).toBe(
    "Couldn't ask apt for updates: Malformed entry 1 in list file /etc/apt/sources.list (Suite)",
  );

  // The next look asks again, although nothing else changed.
  answer = { code: 0, out: waiting, error: "" };
  expect((await own.findUpdates(false)).debian?.count).toBe(2);
});

test("says when Debian's own list is old or was never there", async () => {
  now = start + 4 * day;
  const { problem, debian } = await updater().findUpdates(false);
  expect(problem).toContain("hasn't fetched a new list of packages for days");
  expect(debian?.count).toBe(2);

  // Looked in between, and nothing was new.
  put("var/lib/apt/periodic/update-success-stamp");
  touch("var/lib/apt/periodic/update-success-stamp", start + 3 * day);
  expect((await updater().findUpdates(false)).problem).toBeUndefined();

  rmSync(join(root, "var/lib/apt/lists"), { recursive: true });
  const asked = commands.length;
  expect(await updater().findUpdates(false)).toEqual({
    problem: expect.stringContaining("hasn't fetched its list"),
  });
  expect(commands).toHaveLength(asked);
});

test("installs only what was seen, and nothing without a changer", async () => {
  let installs = 0;
  const own = updater(async () => {
    installs++;
  });
  const { debian } = await own.findUpdates(false);
  expect(debian).toMatchObject({ canInstall: true });
  await own.install(debian!.id, () => {});
  expect(installs).toBe(1);
  answer.out = waiting.replaceAll("13.8+deb13u8", "13.8+deb13u9");
  await expect(own.install(debian!.id, () => {})).rejects.toThrow(
    "other updates by now",
  );
  expect(installs).toBe(1);
  await expect(updater().install(debian!.id, () => {})).rejects.toThrow(
    "only shows the updates",
  );
});

test("a newer kernel that came after the start needs a restart", async () => {
  const own = updater();
  expect(await own.restartNeededSince()).toBeUndefined();
  put("proc/sys/kernel/osrelease", "6.12.9+deb13-amd64\n");
  put("proc/stat", `cpu 1 2 3\nbtime ${Math.floor(Date.now() / 1000) - 60}\n`);
  put("boot/vmlinuz-6.12.9+deb13-amd64");
  put("boot/vmlinuz-6.12.8+deb13-amd64");
  expect(await own.restartNeededSince()).toBeUndefined();
  put("boot/vmlinuz-6.12.74+deb13-amd64");
  expect(await own.restartNeededSince()).toBeString();
  // It was there at the start already, so somebody chose the older one.
  put("proc/stat", `btime ${Math.floor(Date.now() / 1000) + 60}\n`);
  expect(await own.restartNeededSince()).toBeUndefined();

  put("run/reboot-required");
  touch("run/reboot-required", start);
  expect(await own.restartNeededSince()).toBe("2026-12-20T10:00:00.000Z");
});

test("no restart is offered into a kernel that ZFS wasn't built for", async () => {
  put("usr/local/lib/snakeden/system");
  put("proc/sys/kernel/osrelease", "6.12.8+deb13-amd64\n");
  put("proc/stat", `btime ${Math.floor(Date.now() / 1000) - 60}\n`);
  put("boot/vmlinuz-6.12.8+deb13-amd64");
  put("boot/vmlinuz-6.12.74+deb13-amd64");
  put("run/reboot-required");
  put("run/reboot-required.pkgs", "linux-image-6.12.74+deb13-amd64\n");
  const own = updater();
  script.kernel = "6.12.74+deb13-amd64\tready\t\n";
  expect(await own.restartNeededSince()).toBeString();
  expect((await own.findUpdates(false)).problem).toBeUndefined();

  script.kernel = "6.12.74+deb13-amd64\tzfs\t6.12.8+deb13-amd64\n";
  expect(await own.restartNeededSince()).toBeUndefined();
  expect((await own.findUpdates(false)).problem).toBe(
    "ZFS couldn't be built for the new kernel 6.12.74+deb13-amd64. The machine starts 6.12.8+deb13-amd64 until that works.",
  );
  script.kernel = "6.12.74+deb13-amd64\tzfs\t\n";
  expect((await own.findUpdates(false)).problem).toContain(
    "Don't restart the machine",
  );
  // Something else wants a restart too, and that one goes on with the old kernel.
  put("run/reboot-required.pkgs", "linux-image-6.12.74+deb13-amd64\ndbus\n");
  expect(await own.restartNeededSince()).toBeString();
});

test("goes back to an older system that is still there", async () => {
  const own = updater();
  expect(await own.previous()).toBeUndefined();
  expect(commands).toEqual([]);
  put("usr/local/lib/snakeden/system");
  expect(await own.previous()).toBeUndefined();
  script.list = `20261201t030000\t2026-12-01T03:00:00Z\t6.12.8+deb13-amd64\tbefore an update
20261220t030000\t2026-12-20T03:00:00Z\t6.12.9+deb13-amd64\tbefore an update
`;
  const newest = await own.previous();
  expect(newest).toEqual({
    id: "20261220t030000",
    name: "Debian of 2026-12-20T03:00:00Z",
  });
  await own.goBack(newest!.id, () => {});
  expect(commands.at(-1)).toBe("back 20261220t030000");
  await expect(own.goBack("20260101t000000", () => {})).rejects.toThrow(
    "isn't there any more",
  );
});
