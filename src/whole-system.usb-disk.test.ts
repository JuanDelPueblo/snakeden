import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  chownSync,
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  rmSync,
  statfsSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { Exfat, hashOf } from "./agent/backups/test-exfat.ts";
import { password, sh } from "./agent/backups/test-lab.ts";
import type { Backup, BackupTarget, DenState } from "./core/types.ts";
import {
  everythingIn,
  isLinked,
  linkOf,
  lookInto,
  partition,
  UsbDisk,
} from "./test-usb.ts";
import { machineId, wholeSystem, type WholeSystem } from "./whole-system.ts";

// A real den, the real service of a machine and disks with exFAT and NTFS, which are pulled out for real:
// only in a virtual machine of QEMU, as root, with its folder for temporary files on btrfs.
// image/test/prove-usb.sh starts it. USB_MONITOR is where QEMU listens. It needs the drives "films"
// with 3 GB and nothing on it, and "windows" with NTFS on its first partition.
const monitor = process.env.USB_MONITOR;
/** The folder of a pool that is backed up too. */
const photos = process.env.USB_FOLDER ?? "";
const place = "/run/snakeden/disk";
const target = `${machineId}/Films`;
const compose = `services:
  web:
    image: wiki:1.0.0
    volumes: ["\${APP_DATA}/db:/data"]
`;
const hasErrors =
  'The disk "Films" has errors. Copy your own files from it, then repair it on a Windows PC or Mac.';
const minutes = 60_000;

/** The UUID appears once the kernel and udev have looked at a disk that was just plugged in. */
async function uuidOf(part: string, mustBeLinked = false): Promise<string> {
  let looked = "";
  for (let tries = 0; tries < 100; tries++) {
    const answer = Bun.spawnSync([
      "blkid",
      "-p",
      "-o",
      "value",
      "-s",
      "UUID",
      part,
    ]);
    const uuid = answer.stdout.toString().trim();
    looked = `exit ${answer.exitCode}: ${answer.stderr.toString()}`;
    if (answer.exitCode === 0 && uuid && (!mustBeLinked || isLinked(uuid))) {
      return uuid;
    }
    await Bun.sleep(100);
  }
  throw new Error(`No UUID on ${part} (${looked}).`);
}

describe.skipIf(!monitor)("a disk with exFAT", () => {
  const usb = new UsbDisk(monitor ?? "", "films");
  let system: WholeSystem;
  let uuid = "";
  /** What was on the disk before SnakeDen has seen it. */
  let foreign: Record<string, string> = {};

  beforeAll(async () => {
    const part = partition(await usb.plugIn({ isBlank: true }));
    sh(["mkfs.exfat", "-L", "My Films", part]);
    uuid = await uuidOf(part);
    await lookInto(part, fillWithFilms, "rw");
    foreign = await lookInto(part, everythingIn);
    await usb.pullOut();

    putStrangeFiles(photos);
    system = await wholeSystem(
      {
        [`${machineId}/machine.toml`]: 'pools = ["tank"]\n',
        [`${machineId}/wiki/compose.yaml`]: compose,
      },
      {
        environment: { REAL_BACKUPS: process.env.USB_BACKUPS ?? "all" },
        patienceMs: 3 * minutes,
      },
    );
    await system.join();
    system.startAgent();
    await system.until(system.app("wiki"), "the app in Git");
    await system.change("/api/config/apply", await system.applyAll());
    putStrangeFiles(data());
  }, 10 * minutes);
  afterAll(async () => {
    console.log(system?.agentLog());
    // Nobody can delete the states before a restore, as long as they can't be changed.
    const snapshots = join(system.agentFolder, "snapshots");
    const change = ["btrfs", "property", "set", "-f", "{}", "ro", "false", ";"];
    sh(["find", snapshots, "-inum", "256", "-exec", ...change]);
    await system?.stop();
  });

  const data = (path = "") => join(system.agentFolder, "apps/wiki", path);
  const own = ({ backups }: DenState) => backups[0]!;
  const films = (state: DenState) =>
    own(state).targets.find(({ name }) => name === "Films");
  /** Waits until nothing happens there any more. */
  const settled = async (
    what: string,
    isRight: (target: BackupTarget) => unknown,
  ) =>
    await system.until((state) => {
      const one = films(state);
      return one && !one.busy && isRight(one) ? one : undefined;
    }, what);
  const backUp = () =>
    system.change("/api/backups/run", { id: target, action: "back-up" });
  const listed = async (item: string) =>
    (
      await system.get<{ backups: Backup[] }>(
        `/api/backups/list?${new URLSearchParams({ machine: machineId, item })}`,
      )
    ).backups;
  /** Everything else on the disk is as it was, and only one folder is new. */
  const expectForeign = async () => {
    expect(readdirSync(place)).toEqual([]);
    await lookInto(linkOf(uuid), (folder) => {
      const { snakeden, ...rest } = Object.fromEntries(
        readdirSync(folder).map((name) => [name, true]),
      );
      expect(snakeden).toBe(true);
      expect(readdirSync(join(folder, "snakeden"))).toEqual([machineId]);
      expect(Object.keys(rest).toSorted()).toEqual(["Filme 2019", "Notes.txt"]);
      const now = Object.entries(everythingIn(folder)).filter(
        ([path]) => !path.startsWith("snakeden"),
      );
      expect(Object.fromEntries(now)).toEqual(foreign);
    });
  };

  test(
    "is offered with its name and size, and set up from the app",
    async () => {
      expect(own(await system.read()).disks).toEqual([]);
      await usb.plugIn();
      const { disks } = own(
        await system.until(
          (state) => own(state).disks.length > 0 && state,
          "the disk",
        ),
      );
      expect(uuid).toMatch(/^[\dA-F]{4}-[\dA-F]{4}$/);
      expect(disks).toEqual([
        { uuid, name: "My Films", sizeBytes: expect.any(Number) },
      ]);
      expect(disks[0]!.sizeBytes).toBeWithin(2.9e9, 3.3e9);

      const done = await system.change("/api/backups/targets", {
        ...{ machine: machineId, name: "Films", kind: "disk" },
        ...{ uuid, everyDays: 30, password },
      });
      expect(done).toMatchObject({ status: "succeeded" });
      const toml = await system.github.file(`${machineId}/machine.toml`);
      expect(toml).toContain(`uuid = "${uuid}"`);
      const { problems } = await settled(
        "the first backup and a test of it",
        ({ goodAt, disk, test }) => goodAt && test && disk?.mayBeRemoved,
      );
      expect(problems).toEqual([]);
      await expectForeign();
    },
    10 * minutes,
  );

  test(
    "an app and a folder come back as they were",
    async () => {
      const toml = await system.github.file(`${machineId}/machine.toml`);
      const folder = `\n[[backup.folder]]\npath = "${photos}"\nto = ["Films"]\n`;
      await system.github.push("main", {
        [`${machineId}/machine.toml`]: toml.trimEnd() + folder,
      });
      await system.post("/api/config/check", { id: `agent:${machineId}` });
      await system.until(
        (state) => own(state).items.some(({ id }) => id === `folder:${photos}`),
        "the folder in Git",
      );
      const app = everythingIn(data());
      const pool = everythingIn(photos);
      expect(Object.keys(app).length).toBeGreaterThan(10);
      expect(await backUp()).toMatchObject({ status: "succeeded" });
      const backups = await listed("app:wiki");
      expect(backups).toHaveLength(2);

      rmSync(data("strange"), { recursive: true });
      writeFileSync(data("later"), "later");
      const restored = await system.change("/api/backups/restore-app", {
        ...{ item: "app:wiki", target, backup: backups[0]!.id },
        version: "now",
      });
      expect(restored).toMatchObject({ status: "succeeded" });
      expect(everythingIn(data())).toEqual(app);

      const [backup] = await listed(`folder:${photos}`);
      const files = await system.change("/api/backups/restore-files", {
        ...{ target, backup: backup!.id, path: "strange" },
      });
      expect(files).toMatchObject({ status: "succeeded" });
      const now = everythingIn(photos);
      const copy = Object.keys(now).find((name) => !(name in pool))!;
      expect(everythingIn(join(photos, copy))).toEqual(
        everythingIn(join(photos, "strange")),
      );
      rmSync(join(photos, copy), { recursive: true });
      await expectForeign();
    },
    10 * minutes,
  );

  const shares = [0.02, 0.1, 0.2, 0.35, 0.5, 0.65, 0.8, 0.9];
  for (const [round, share] of shares.entries()) {
    test(
      `can be pulled out in the middle of a backup (${share})`,
      async () => {
        const size = 100_000_000;
        writeFileSync(data(`large-${round}`), randomBytes(size));
        const freeIn = (folder: string) => {
          const { bavail, bsize } = statfsSync(folder);
          return bavail * bsize;
        };
        const before = await lookInto(linkOf(uuid), freeIn);
        const id = await system.begin("/api/backups/run", {
          ...{ id: target, action: "back-up" },
        });
        await system.until(
          (state) => films(state)?.busy?.step.startsWith("Backing up wiki"),
          "the backup of the app",
        );
        // Without the disk, this throws.
        const mounted = join(place, uuid.toLowerCase());
        while (before - freeIn(mounted) < size * share) await Bun.sleep(10);
        await usb.pullOut();
        expect(await system.endOf(id)).toMatchObject({
          status: "failed",
          problem:
            "The disk was pulled out before the backup was done. Plug it in again.",
        });
        await settled(
          "a target without its disk",
          ({ disk }) => !disk?.isThere,
        );
        expect(existsSync(join(place, uuid.toLowerCase()))).toBe(false);

        let since = new Date().toISOString();
        const part = `${await usb.plugIn()}1`;
        // It goes on by itself, and may have begun already.
        const { last } = await settled(
          "the next backup, or what is wrong",
          ({ last }) => last && last.at > since,
        );
        const outcome = last!.succeeded ? "works at once" : "has errors";
        console.log(`RESULT pulled out at ${share * 100} %: ${outcome}`);
        if (!last!.succeeded) {
          expect(last!.message).toBe(hasErrors);
          const before = hashOf(part);
          expect(await backUp()).toMatchObject({ problem: hasErrors });
          expect(await listed("app:wiki")).not.toEqual([]);
          expect(hashOf(part)).toBe(before);
          repairElsewhere(part);
          await usb.pullOut();
          await settled("no disk", ({ disk }) => !disk?.isThere);
          since = new Date().toISOString();
          await usb.plugIn();
        }
        const { problems } = await settled(
          "a good backup",
          ({ goodAt = "", disk }) => goodAt > since && disk?.mayBeRemoved,
        );
        expect(problems).toEqual([]);
        const run = { id: target, action: "check-backups" };
        expect(await system.change("/api/backups/run", run)).toMatchObject({
          status: "succeeded",
        });
        await expectForeign();
      },
      15 * minutes,
    );
  }

  for (const damaged of ["Notes.txt", `snakeden/${machineId}/snapshots`]) {
    test(
      `with an error in ${damaged} is left to a person, and can still be read`,
      async () => {
        const backups = await listed("app:wiki");
        // Its link would be gone for a moment after every change.
        let part = realpathSync(linkOf(uuid));
        new Exfat(part).breakRecord(damaged);
        new Exfat(part).leaveOpen();
        const before = hashOf(part);
        const since = new Date().toISOString();
        await usb.pullOut();
        await settled("no disk", ({ disk }) => !disk?.isThere);
        part = `${await usb.plugIn()}1`;
        const { last } = await settled(
          "an answer about it",
          ({ last }) => last && last.at > since,
        );
        expect(last!.message).toBe(hasErrors);
        expect(await backUp()).toMatchObject({
          status: "failed",
          problem: hasErrors,
        });
        if (damaged === "Notes.txt") {
          const app = everythingIn(data());
          rmSync(data("strange"), { recursive: true });
          const restored = await system.change("/api/backups/restore-app", {
            ...{ item: "app:wiki", target, backup: backups[0]!.id },
            version: "now",
          });
          expect(restored).toMatchObject({ status: "succeeded" });
          expect(everythingIn(data())).toEqual(app);
        }
        expect(hashOf(part)).toBe(before);
        // Somebody repairs it.
        new Exfat(part).breakRecord(damaged);
        expect(await backUp()).toMatchObject({ status: "succeeded" });
        await expectForeign();
      },
      10 * minutes,
    );
  }

  test(
    "that is full of other files says so, and nothing breaks",
    async () => {
      const large = "Filme 2019/large.mkv";
      await lookInto(
        linkOf(uuid),
        (folder) => {
          const { bavail, bsize } = statfsSync(folder);
          const size = `${bavail * bsize - 40_000_000}`;
          // exFAT has no holes, so this takes the space.
          sh(["truncate", "--size", size, join(folder, large)]);
        },
        "rw",
      );
      // Too much even after the old backups are gone.
      writeFileSync(data("large-0"), randomBytes(400_000_000));
      const answer = await backUp();
      expect(answer).toMatchObject({
        status: "failed",
        problem:
          '"Films" is full. Free up some space there, or keep fewer backups.',
      });
      expect(readdirSync(place)).toEqual([]);
      // Old ones may go to make space, but never all of them.
      expect(await listed("app:wiki")).not.toEqual([]);
      await lookInto(
        linkOf(uuid),
        (folder) => rmSync(join(folder, large)),
        "rw",
      );
      // Its folder has another time now.
      foreign["Filme 2019"] = await lookInto(
        linkOf(uuid),
        (folder) => everythingIn(folder)["Filme 2019"]!,
      );
      expect(await backUp()).toMatchObject({ status: "succeeded" });
      const run = { id: target, action: "check-backups" };
      expect(await system.change("/api/backups/run", run)).toMatchObject({
        status: "succeeded",
      });
      await expectForeign();
    },
    15 * minutes,
  );

  test.skipIf(process.env.USB_NTFS === "works")(
    "with NTFS isn't offered, and the message says what to do",
    async () => {
      const windows = new UsbDisk(monitor!, "windows");
      const part = `${await windows.plugIn()}1`;
      const other = await uuidOf(part, true);
      expect(isLinked(other)).toBe(true);
      const before = sh(["sha256sum", part]);
      const toml = await system.github.file(`${machineId}/machine.toml`);
      await system.github.push("main", {
        [`${machineId}/machine.toml`]: `${toml.trimEnd()}\n\n[[backup.target]]\nname = "Windows"\nkind = "disk"\nuuid = "${other}"\n`,
      });
      await system.post("/api/config/check", { id: `agent:${machineId}` });
      const last = await system.until(
        (state) =>
          own(state).targets.find(({ name }) => name === "Windows")?.last,
        "an answer about the disk",
      );
      expect(last).toMatchObject({
        succeeded: false,
        message:
          'The disk "Windows" has a format that backups can\'t be written to. Use a disk with exFAT, ext4 or XFS, or add a partition with one of these to this disk. Its other files can stay.',
      });
      const { disks } = own(await system.read());
      expect(disks.map(({ name }) => name)).toEqual(["My Films"]);
      expect(sh(["sha256sum", part])).toBe(before);
    },
    5 * minutes,
  );
});

/** What a person does with it on another computer. */
function repairElsewhere(part: string) {
  const { exitCode, stdout } = Bun.spawnSync(["fsck.exfat", "-p", part]);
  console.log(stdout.toString());
  // It has repaired something.
  expect(exitCode).toBe(1);
  sh(["fsck.exfat", "-n", part]);
}

function fillWithFilms(folder: string) {
  const at = new Date("2019-08-03T20:15:00Z");
  const write = (path: string, content: string | Uint8Array) => {
    writeFileSync(join(folder, path), content);
    utimesSync(join(folder, path), at, at);
  };
  write("Notes.txt", "Not mine\n");
  mkdirSync(join(folder, "Filme 2019/Straße – 夏"), { recursive: true });
  for (let i = 0; i < 40; i++) {
    write(`Filme 2019/${i}.mkv`, randomBytes(500_000 * (i % 9) + i));
  }
  write("Filme 2019/Straße – 夏/Größe.mkv", randomBytes(5_000_001));
  write("Filme 2019/empty", "");
}

/** Names, owners, rights, times and links that exFAT itself can't hold. */
function putStrangeFiles(top: string) {
  const folder = join(top, "strange");
  mkdirSync(join(folder, "deep/er"), { recursive: true });
  const names = [
    ...['a:b*c?d"e<f>g|h\\i', "line\nbreak", " space at both ends "],
    ...["ends with a dot.", "CON", "Same", "same", "ü – 夏 🐍", "-n"],
    ...["x".repeat(255), "$(id)"],
  ].map((name) => Buffer.from(name));
  names.push(Buffer.from([0x62, 0xff, 0xfe, 0x63]));
  for (const [i, name] of names.entries()) {
    const path = Buffer.concat([Buffer.from(`${folder}/`), name]);
    writeFileSync(path, `${i}`);
    chownSync(path, 1000 + i, 2000 + i);
    chmodSync(path, [0o600, 0o644, 0o755, 0o4711, 0o000][i % 5]!);
    utimesSync(path, i * 1e8, i * 1e8 + 0.123);
  }
  writeFileSync(join(folder, "deep/er/empty"), "");
  linkSync(join(folder, "same"), join(folder, "deep/hard"));
  symlinkSync("../same", join(folder, "deep/soft"));
  symlinkSync("/nowhere/at all", join(folder, "deep/broken"));
  sh(["truncate", "--size", "50M", join(folder, "holes")]);
  appendFileSync(join(folder, "holes"), "end");
  chownSync(join(folder, "deep"), 1000, 65_534);
  chmodSync(join(folder, "deep"), 0o2770);
}
