import {
  afterEach,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statfsSync,
  statSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { run, type Run } from "../run.ts";
import { backupLayoutOf } from "./layout.ts";
import { BackupState } from "./state.ts";
import { Exfat, hashOf } from "./test-exfat.ts";
import {
  hasExfat,
  Lab,
  password,
  sh,
  type TestDisk,
  until,
} from "./test-lab.ts";
import type { BackupsReport } from "./types.ts";

/** Real restic and rclone, and disks that go away. Needs root. */
describe.skipIf(!process.env.BACKUP_TEST)("targets", () => {
  setDefaultTimeout(180_000);
  let lab: Lab;
  beforeEach(async () => {
    lab = new Lab({ size: "2G", poolSize: "400M" });
    await lab.install("wiki");
  });
  afterEach(() => lab.remove());

  const aWeekLater = () => {
    const path = join(lab.root, "backup", "state.json");
    const state = JSON.parse(readFileSync(path, "utf8"));
    delete state.targets[0].prunedAt;
    writeFileSync(path, JSON.stringify(state));
    lab.start();
  };
  const freePort = () => {
    const socket = { data: () => {} };
    const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket });
    listener.stop(true);
    return listener.port;
  };
  /** Ends when the server answers. */
  async function serve(
    what: "webdav" | "restic",
    folder: string,
    port: number,
  ) {
    const server = Bun.spawn(
      [
        ...["rclone", "serve", what, folder],
        ...["--addr", `127.0.0.1:${port}`, "--user", "home"],
        ...["--pass", "server-password", "--config", "/dev/null"],
      ],
      { stdout: "ignore", stderr: "inherit" },
    );
    for (const end = performance.now() + 30_000; ; await Bun.sleep(50)) {
      const isUp = await fetch(`http://127.0.0.1:${port}/`).then(
        () => true,
        () => false,
      );
      // Another program could have the port and answer instead.
      if (server.exitCode !== null) {
        throw new Error(`"rclone serve ${what}" has ended.`);
      }
      if (isUp) return server;
      if (performance.now() > end) {
        server.kill("SIGKILL");
        throw new Error(`"rclone serve ${what}" doesn't answer.`);
      }
    }
  }
  const targetOf = async () => (await lab.backups.report()).targets[0]!;
  const fill = (megabytes: number, name = "large") => {
    for (let i = 0; i < megabytes / 10; i++) {
      writeFileSync(lab.data("wiki", `${name}-${i}`), randomBytes(1e7));
    }
  };
  /** Begins a backup, and answers when the data of the app is on its way. */
  async function beginBackup(name = "Vault") {
    const steps: string[] = [];
    const going = lab.backups.backUp(name, (step) => steps.push(step));
    // Whoever only wants to know how it ends looks later.
    going.catch(() => {});
    await until(
      () => `a backup of the app. The steps: ${steps.join(", ")}`,
      () => steps.some((step) => step.startsWith("Backing up wiki")),
    );
    await Bun.sleep(1_000);
    // Not the promise itself, or this would wait for its end.
    return { going };
  }
  /** Looks after everything by itself, until the report is as it should be. */
  async function watchUntil(
    what: string,
    isRight: (report: BackupsReport) => boolean,
    meanwhile?: (report: BackupsReport) => void,
  ): Promise<BackupsReport> {
    const controller = new AbortController();
    let last: BackupsReport | undefined;
    const watching = lab.backups.watch((report) => {
      meanwhile?.(report);
      last = report;
    }, controller.signal);
    try {
      await until(
        () => `${what}. The last report: ${JSON.stringify(last)}`,
        () => last !== undefined && isRight(last),
        90_000,
      );
    } finally {
      controller.abort();
      await watching;
    }
    return last!;
  }

  test("a wrong password changes nothing", async () => {
    lab.configure(lab.target());
    await lab.backups.backUp("Vault");
    const before = readdirSync(join(lab.pool, "vault"), { recursive: true });
    lab.configure(lab.target(), { BACKUP_PASSWORD: "something-else-now" });
    const words = `The password in backup.env doesn't open the backups in "Vault".`;
    await expect(lab.backups.backUp("Vault")).rejects.toThrow(words);
    const [list] = await lab.backups.list();
    expect(list!.problem).toStartWith(words);
    expect(readdirSync(join(lab.pool, "vault"), { recursive: true })).toEqual(
      before,
    );
    expect(lab.leftovers()).toEqual([]);
  });

  test("backups that are gone aren't replaced by new ones without a word", async () => {
    lab.configure(lab.target());
    const vault = join(lab.pool, "vault");
    await lab.backups.backUp("Vault");
    renameSync(vault, `${vault}.elsewhere`);
    await expect(lab.backups.backUp("Vault")).rejects.toThrow(
      'The backups that were in "Vault" are gone.',
    );
    expect(existsSync(join(vault, "config"))).toBe(false);
    // Another place is another matter.
    lab.configure(lab.target().replace("/vault", "/new"));
    expect((await lab.backups.backUp("Vault")).succeeded).toBe(true);
  });

  test("without its pool, nothing lands on the disk of the system", async () => {
    lab.configure(lab.target());
    lab.start({ isMounted: () => false });
    await expect(lab.backups.backUp("Vault")).rejects.toThrow(
      `${lab.pool} isn't there, so "Vault" can't be reached.`,
    );
    expect(existsSync(join(lab.pool, "vault"))).toBe(false);
  });

  test("a place that has only a part of a repository is left alone", async () => {
    lab.configure(lab.target());
    const vault = join(lab.pool, "vault");
    lab.restic(vault, "init");
    rmSync(join(vault, "config"));
    await expect(lab.backups.backUp("Vault")).rejects.toThrow(
      "Then empty the folder.",
    );
    expect(readdirSync(join(vault, "keys"))).toHaveLength(1);
    rmSync(vault, { recursive: true });
    expect((await lab.backups.backUp("Vault")).succeeded).toBe(true);
  });

  test("only the lock of somebody else is in the way", async () => {
    lab.configure(lab.target());
    await lab.backups.backUp("Vault");
    const vault = join(lab.pool, "vault");
    const locks = () => lab.locks(vault);
    fill(50);
    /** Restic is killed in the middle of something. */
    const lock = async (host: string) => {
      const script = `hostname ${host} && exec restic -r ${vault} --no-cache --limit-upload 100 backup ${lab.data("wiki")}`;
      const holder = Bun.spawn(["unshare", "--uts", "sh", "-c", script], {
        env: { ...process.env, RESTIC_PASSWORD: password },
        ...{ stdout: "ignore", stderr: "ignore" },
      });
      await until("a lock of restic", () => locks().length > 0);
      holder.kill("SIGKILL");
      await holder.exited;
    };
    await lock(hostname());
    expect((await lab.backups.backUp("Vault")).succeeded).toBe(true);
    expect(locks()).toEqual([]);

    await lock("other-computer");
    aWeekLater();
    // Somebody can restore there while this machine goes on. Only nothing is deleted meanwhile.
    const { succeeded, message } = await lab.backups.backUp("Vault");
    expect(succeeded).toBe(true);
    expect(message).toContain(
      'The computer "other-computer" uses the backups in "Vault"',
    );
    expect(locks()).toHaveLength(1);
  });

  test("rclone keeps the sign-in that it has got, until Git has a new one", async () => {
    const remote = join(lab.folder, "cloud");
    mkdirSync(remote);
    const port = freePort();
    const server = await serve("webdav", remote, port);
    const obscured = sh(["rclone", "obscure", "server-password"]).trim();
    const config = (more = "") =>
      `[cloud]\ntype = webdav\nurl = http://127.0.0.1:${port}\nuser = home\npass = ${obscured}\n${more}`;
    const toml = `
[[backup.target]]
name = "Cloud"
kind = "rclone"
path = "cloud:backups/home"
schedule = "0 3 1 1 *"
upload_limit = 100000
`;
    const secrets = { BACKUP_PASSWORD: password };
    try {
      lab.configure(toml, secrets, config());
      expect((await lab.backups.backUp("Cloud")).succeeded).toBe(true);
      expect(existsSync(join(remote, "backups/home/config"))).toBe(true);

      const folder = join(lab.root, "backup", "rclone");
      const [name] = readdirSync(folder).filter((one) => one.endsWith("conf"));
      const own = join(folder, name!);
      writeFileSync(own, `${config()}vendor = refreshed\n`);
      lab.start();
      await lab.backups.backUp("Cloud");
      expect(readFileSync(own, "utf8")).toContain("refreshed");
      lab.configure(toml, secrets, config("vendor = other\n"));
      await lab.backups.backUp("Cloud");
      expect(readFileSync(own, "utf8")).not.toContain("refreshed");

      const [list] = await lab.backups.list({
        item: { kind: "app", app: "wiki" },
      });
      expect(list!.backups).toHaveLength(3);
      const backup = list!.backups[0]!.id;
      rmSync(lab.data("wiki", "db"), { recursive: true });
      await lab.backups.restoreApp({ target: "Cloud", backup });
      expect(existsSync(lab.data("wiki", "db/written-by"))).toBe(true);

      lab.configure(toml.replace("cloud:", "other:"), secrets, config());
      await expect(lab.backups.backUp("Cloud")).rejects.toThrow(
        `rclone.conf doesn't have the remote "other"`,
      );
    } finally {
      server.kill("SIGKILL");
    }
  });

  test("rclone.conf can't start a program", async () => {
    const pwned = join(lab.folder, "pwned");
    const script = join(lab.folder, "x.sh");
    writeFileSync(script, `#!/bin/sh\nid > ${pwned}\n`, { mode: 0o755 });
    const toml = `
[[backup.target]]
name = "Drive"
kind = "rclone"
path = "drive:b"
schedule = "0 3 1 1 *"
`;
    for (const config of [
      `type = sftp\nhost = example.com\nssh = ${script}`,
      `type = webdav\nurl = http://127.0.0.1:9/\nbearer_token_command = ${script}`,
    ]) {
      lab.configure(toml, undefined, `[drive]\n${config}\n`);
      await expect(lab.backups.backUp("Drive")).rejects.toThrow(
        "which can't be used here",
      );
      expect(existsSync(pwned)).toBe(false);
    }
  });

  test("a server for restic asks for a user", async () => {
    const remote = join(lab.folder, "server");
    mkdirSync(remote);
    const port = freePort();
    const server = () => serve("restic", remote, port);
    let running = await server();
    const toml = `
[[backup.target]]
name = "Server"
kind = "rest"
path = "http://127.0.0.1:${port}/home/"
schedule = "0 3 1 1 *"
`;
    const secrets = {
      BACKUP_PASSWORD: password,
      BACKUP_REST_USER: "home",
      BACKUP_REST_PASSWORD: "server-password",
    };
    try {
      lab.configure(toml, secrets);
      expect((await lab.backups.backUp("Server")).succeeded).toBe(true);
      lab.configure(toml, { ...secrets, BACKUP_REST_PASSWORD: "wrong-one" });
      const wrong = await lab.backups.backUp("Server").catch(String);
      expect(wrong).toContain("doesn't accept the user and the password");
      expect(wrong).not.toContain("wrong-one");

      // The connection is lost for a while in the middle of a backup.
      lab.configure(toml, secrets);
      fill(100);
      const going = lab.backups.backUp("Server");
      await Bun.sleep(1_500);
      running.kill("SIGKILL");
      await running.exited;
      await Bun.sleep(3_000);
      running = await server();
      expect((await going).succeeded).toBe(true);
    } finally {
      running.kill("SIGKILL");
    }
  });

  test("without a network, nobody waits for long", async () => {
    lab.configure(`
[[backup.target]]
name = "Server"
kind = "rest"
path = "http://127.0.0.1:9/home/"
schedule = "0 3 1 1 *"
`);
    const [list] = await lab.backups.list();
    expect(list!.backups).toEqual([]);
    expect(list!.problem).toMatch(
      /"Server" (stopped answering|can't be reach)/,
    );
    // A backup has more patience, but a restart doesn't wait for that.
    const going = lab.backups.backUp("Server").catch(String);
    await Bun.sleep(2_000);
    await lab.backups.hold();
    expect(await going).toContain("A new one starts by itself.");
  });

  for (const kind of ["ext4", "exfat"] as const)
    describe.skipIf(kind === "exfat" && !hasExfat)(
      `a disk with ${kind}`,
      () => {
        let usb: TestDisk;
        const toml = () => `
[[backup.target]]
name = "USB disk"
kind = "disk"
uuid = "${usb.uuid}"
every = "30d"
`;
        beforeEach(() => {
          usb = lab.addDisk("usb", kind, "500M");
          lab.configure(toml());
        });

        test("is backed up to when somebody plugs it in", async () => {
          await expect(lab.backups.backUp("USB disk")).rejects.toThrow(
            'The disk "USB disk" isn\'t plugged in.',
          );
          const steps = new Set<string>();
          let isPluggedIn = false;
          const report = await watchUntil(
            "a backup and a test of it",
            ({ targets: [target] }) =>
              target?.disk?.mayBeRemoved === true && target.test !== undefined,
            ({ targets: [target] }) => {
              if (target!.busy) steps.add(target!.busy.step);
              if (isPluggedIn) return;
              isPluggedIn = true;
              lab.plugIn(usb);
            },
          );
          const [target] = report.targets;
          expect(target).toMatchObject({
            disk: { isThere: true, mayBeRemoved: true },
            last: { succeeded: true },
            test: { succeeded: true },
            alerts: [],
          });
          expect(steps.size).toBeGreaterThan(1);
          // Nothing holds on to it.
          expect(lab.leftovers()).toEqual([]);
          const look = join(lab.folder, "look");
          usb.mount(look);
          expect(readdirSync(join(look, "snakeden", "home"))).toContain(
            "config",
          );
          sh(["umount", look]);
          const [list] = await lab.backups.list();
          expect(list!.backups).toHaveLength(2);
          expect(lab.leftovers()).toEqual([]);
        });

        test("can be pulled out in the middle of a backup", async () => {
          usb = lab.addDisk("system/usb", kind, "500M");
          lab.configure(toml());
          lab.plugIn(usb);
          await lab.backups.backUp("USB disk");
          // Restic renames temporary files while writing. Walking the directory
          // can lose a file between reading its name and asking for its size.
          const look = join(lab.folder, "look");
          usb.mount(look);
          const free = statfsSync(look).bfree;
          sh(["umount", look]);
          fill(150);
          const going = lab.backups.backUp("USB disk").catch(String);
          const place = join(lab.places, usb.uuid.toLowerCase());
          const data = join(place, "snakeden", "home", "data");
          await until("40 MB written to the disk", () => {
            if (!existsSync(data)) return false;
            const { bfree, bsize } = statfsSync(data);
            return (free - bfree) * bsize >= 40_000 * 1024;
          });
          // What is on it at this moment is all that it ever gets.
          const pulled = lab.copyDisk(usb);
          lab.pullOut(usb);
          expect(await going).toContain("The disk was pulled out before");
          expect(await targetOf()).toMatchObject({
            last: { succeeded: false },
            disk: { isThere: false },
          });
          expect(lab.leftovers()).toEqual([]);

          lab.plugIn(pulled);
          const before = hashOf(pulled.device);
          const next = await lab.backups.backUp("USB disk").catch(String);
          if (typeof next === "string") {
            // exFAT has no journal, so a pull can leave errors. Then nothing is written to the disk.
            expect(kind).toBe("exfat");
            expect(next).toContain(
              'The disk "USB disk" has errors. Copy your own files from it, then repair it on a Windows PC or Mac.',
            );
            expect(hashOf(pulled.device)).toBe(before);
            // A person repairs it on another computer.
            Bun.spawnSync(["fsck.exfat", "-p", pulled.device]);
            await lab.backups.backUp("USB disk");
          }
          await lab.backups.check("USB disk");
          const [list] = await lab.backups.list({
            item: { kind: "app", app: "wiki" },
          });
          expect(list!.backups).toHaveLength(2);
          const large = readFileSync(lab.data("wiki", "large-3"));
          fill(150);
          const backup = list!.backups[0]!.id;
          await lab.backups.restoreApp({ target: "USB disk", backup });
          expect(readFileSync(lab.data("wiki", "large-3")).equals(large)).toBe(
            true,
          );
        });

        test("that can't be read is never formatted", async () => {
          sh([
            ...["dd", "if=/dev/zero", `of=${usb.device}`, "bs=1M", "count=5"],
            "conv=notrunc",
          ]);
          lab.plugIn(usb);
          await expect(lab.backups.backUp("USB disk")).rejects.toThrow(
            /can't be read|can't be opened|can't be written to/,
          );
          const { disk } = await targetOf();
          expect(disk).toMatchObject({ isThere: true, mayBeRemoved: false });
          expect(lab.leftovers()).toEqual([]);
        });

        test("that is full at first can be used when there is space", async () => {
          const look = join(lab.folder, "look");
          usb.mount(look);
          // Enough for a beginning, but not for all of the folders.
          writeFileSync(join(look, "space"), Buffer.alloc(500_000));
          const film = join(look, "film");
          Bun.spawnSync(["dd", "if=/dev/zero", `of=${film}`, "bs=1M"]);
          rmSync(join(look, "space"));
          sh(["umount", look]);
          lab.plugIn(usb);
          await expect(lab.backups.backUp("USB disk")).rejects.toThrow(
            '"USB disk" is full. Free up some space there, or keep fewer backups.',
          );
          expect(lab.leftovers()).toEqual([]);
          usb.mount(look);
          rmSync(film);
          sh(["umount", look]);
          expect((await lab.backups.backUp("USB disk")).succeeded).toBe(true);
        });
      },
    );

  describe.skipIf(!hasExfat)("a disk with files of others in its exfat", () => {
    let usb: TestDisk;
    let exfat: Exfat;
    let checks = 0;
    const look = () => join(lab.folder, "look");
    /** As on another computer. */
    const change = (work: (folder: string) => void) => {
      usb.mount(look());
      try {
        work(look());
      } finally {
        sh(["umount", look()]);
      }
    };
    const backUp = () => lab.backups.backUp("USB disk");
    const errors =
      'The disk "USB disk" has errors. Copy your own files from it, then repair it on a Windows PC or Mac.';
    /** Nothing at all changes on the disk, whatever somebody tries. */
    const expectRefused = async (words: string | RegExp = errors) => {
      const before = hashOf(usb.device);
      for (let i = 0; i < 2; i++) {
        await expect(backUp()).rejects.toThrow(words);
        await expect(lab.backups.check("USB disk")).rejects.toThrow(words);
        await expect(lab.backups.repair("USB disk")).rejects.toThrow(words);
        await expect(lab.backups.testRestore("USB disk")).rejects.toThrow(
          words,
        );
        lab.start();
      }
      expect(hashOf(usb.device)).toBe(before);
      expect(lab.leftovers()).toEqual([]);
    };
    const counting: Run = async (command, options) => {
      if (command[0] === "fsck.exfat") checks++;
      return await run(command, options);
    };
    const add = (...options: string[]) => {
      usb = lab.addDisk("usb", "exfat", "500M", ...options);
      lab.configure(`
[[backup.target]]
name = "USB disk"
kind = "disk"
uuid = "${usb.uuid}"
every = "30d"
`);
      exfat = new Exfat(usb.device);
    };
    beforeEach(() => {
      checks = 0;
      fill(30);
    });

    test("isn't used when a file shares its space with one of the backups", async () => {
      add();
      change((folder) =>
        mkdirSync(join(folder, "Photos/2026/Rome"), { recursive: true }),
      );
      lab.plugIn(usb);
      await backUp();
      let pack = "";
      change((folder) => {
        const data = join(folder, "snakeden/home/data");
        const files = readdirSync(data, { recursive: true }).map(String);
        const size = (name: string) => statSync(join(data, name)).size;
        [pack = ""] = files.toSorted((a, b) => size(b) - size(a));
      });
      exfat.giveAway(`snakeden/home/data/${pack}`);
      // Another computer writes to it, and leaves a gap at the beginning. Then it closes the disk.
      change((folder) => {
        const photos = join(folder, "Photos/2026");
        writeFileSync(join(photos, "first.mp4"), randomBytes(1_000_000));
        sh(["sync", "--file-system", photos]);
        writeFileSync(join(photos, "Rome/clip.mp4"), randomBytes(3_000_000));
        sh(["sync", "--file-system", photos]);
        rmSync(join(photos, "first.mp4"));
      });
      await expectRefused();
    });

    test("isn't used when a part of its top folder counts as free", async () => {
      add();
      change((folder) => {
        for (let i = 0; i < 600; i++) {
          writeFileSync(join(folder, `IMG_${i}.jpg`), `photo ${i}`);
        }
      });
      exfat.giveAwayTop();
      exfat.leaveOpen(false);
      // The program for checks sees nothing.
      expect(sh(["fsck.exfat", "-n", usb.device])).toContain("clean.");
      lab.plugIn(usb);
      await expectRefused();
    });

    test("isn't used when a folder of the backups is damaged", async () => {
      add();
      lab.plugIn(usb);
      await backUp();
      for (const path of ["snapshots", ""]) {
        exfat.breakRecord(join("snakeden/home", path));
        await expectRefused();
        exfat.breakRecord(join("snakeden/home", path));
      }
      await backUp();
    });

    test("with errors still gives back what is on it, and changes nothing", async () => {
      add();
      change((folder) => writeFileSync(join(folder, "Notes.txt"), "Not mine"));
      lab.plugIn(usb);
      await backUp();
      exfat.breakRecord("Notes.txt");
      exfat.leaveOpen();
      await expectRefused();
      const before = hashOf(usb.device);
      const [list] = await lab.backups.list({
        item: { kind: "app", app: "wiki" },
      });
      expect(list!.problem).toBeUndefined();
      const large = readFileSync(lab.data("wiki", "large-0"));
      rmSync(lab.data("wiki", "large-0"));
      const from = { target: "USB disk", backup: list!.backups[0]!.id };
      await lab.backups.restoreApp(from);
      expect(readFileSync(lab.data("wiki", "large-0")).equals(large)).toBe(
        true,
      );
      await lab.backups.restoreFiles({ ...from, path: "large-1" });
      expect(hashOf(usb.device)).toBe(before);
      expect(lab.leftovers()).toEqual([]);

      // Somebody repairs it, and it never leaves the machine.
      exfat.breakRecord("Notes.txt");
      expect((await backUp()).succeeded).toBe(true);
    });

    test.each(["records", "top"] as const)(
      "isn't used when Linux can't read some of what it knows (%s)",
      async (part) => {
        add();
        change((folder) => {
          mkdirSync(join(folder, "Photos"));
          writeFileSync(join(folder, "Photos/one.jpg"), "one");
        });
        const at = Math.floor(exfat.placesOf("Photos")[part] / 512);
        const name = `snakeden-${lab.name}`;
        const { device } = usb;
        const all = Number(sh(["blockdev", "--getsz", device]));
        const table = [
          `0 ${at} linear ${device} 0`,
          `${at} 1 error`,
          `${at + 1} ${all - at - 1} linear ${device} ${at + 1}`,
        ].join("\n");
        const command = 'printf "%s\\n" "$1" | dmsetup create "$2"';
        sh(["sh", "-c", command, "sh", table, name]);
        try {
          const broken = realpathSync(`/dev/mapper/${name}`);
          symlinkSync(broken, join(lab.links, usb.uuid));
          expect(() => sh(["dd", `if=${broken}`, "of=/dev/null"])).toThrow();
          // Without the table, nobody can even tell that it's exFAT.
          await expectRefused(/has errors|can't be read/);
        } finally {
          lab.start();
          sh(["dmsetup", "remove", "--retry", name]);
        }
      },
    );

    test("isn't written to while somebody else has it open", async () => {
      add();
      lab.plugIn(usb);
      await backUp();
      const words =
        'The disk "USB disk" is mounted somewhere else on this machine. Unmount it there, then try again.';
      change(() => {});
      usb.mount(look());
      const before = hashOf(usb.device);
      await expect(backUp()).rejects.toThrow(words);
      lab.start();
      await expect(backUp()).rejects.toThrow(words);
      expect(hashOf(usb.device)).toBe(before);
      sh(["umount", look()]);
      expect((await backUp()).succeeded).toBe(true);
    });

    test("is checked once each time that somebody could have changed it", async () => {
      add();
      lab.plugIn(usb);
      lab.start({ run: counting });
      await backUp();
      await backUp();
      await lab.backups.list();
      expect(checks).toBe(1);
      change((folder) => writeFileSync(join(folder, "new"), "new"));
      await backUp();
      await backUp();
      expect(checks).toBe(2);
      lab.pullOut(usb);
      lab.plugIn(usb);
      await lab.backups.list();
      expect(checks).toBe(2);
      await backUp();
      expect(checks).toBe(3);
      lab.start({ run: counting });
      await backUp();
      expect(checks).toBe(4);
    });

    test("can be read during a long check, which can be stopped", async () => {
      add();
      lab.plugIn(usb);
      await backUp();
      const other = lab.addDisk("other", "exfat", "300M");
      lab.plugIn(other);
      lab.configure(`
[[backup.target]]
name = "USB disk"
kind = "disk"
uuid = "${usb.uuid}"

[[backup.target]]
name = "Other"
kind = "disk"
uuid = "${other.uuid}"
`);
      lab.start({
        run: (command, options) =>
          run(
            command[0] === "exfat2img" && command.at(-1) === usb.device
              ? ["sleep", "100"]
              : command,
            options,
          ),
      });
      const steps: string[] = [];
      const going = lab.backups
        .backUp("USB disk", (step) => steps.push(step))
        .catch(String);
      await until("the check", () => steps.includes("Checking the disk"));
      expect((await lab.backups.backUp("Other")).succeeded).toBe(true);
      const lists = await lab.backups.list();
      expect(lists.map(({ backups }) => backups.length)).toEqual([2, 2]);
      const start = performance.now();
      await lab.backups.stop("USB disk");
      expect(await going).toContain("Somebody stopped it.");
      expect(performance.now() - start).toBeLessThan(5_000);
      expect(lab.leftovers()).toEqual([]);
      expect(readdirSync(join(lab.root, "backup/tmp"))).toEqual([]);
    });

    test.each([
      ["4K", 3000],
      ["32K", 3000],
      ["128K", 3000],
      ["1M", 200],
    ])(
      "is used with parts of %s and odd files, which stay as they are",
      async (size, count) => {
        add("-c", size, "-L", "Müller 夏");
        change((folder) => {
          mkdirSync(join(folder, "Straße/deep/er"), { recursive: true });
          for (let i = 0; i < count; i++) {
            const place = i % 3 === 0 ? "Straße/deep" : "";
            writeFileSync(
              join(folder, place, `IMG ${i} – ${"ü".repeat(i % 90)}`),
              i % 5 === 0 ? "" : `photo ${i}`,
            );
          }
          for (let i = 0; i < count; i += 4) {
            const place = i % 3 === 0 ? "Straße/deep" : "";
            rmSync(join(folder, place, `IMG ${i} – ${"ü".repeat(i % 90)}`));
          }
          const file = openSync(join(folder, "in pieces"), "w");
          const others = openSync(join(folder, "other pieces"), "w");
          for (let i = 0; i < 8; i++) {
            writeSync(file, randomBytes(1_200_000));
            fsyncSync(file);
            writeSync(others, randomBytes(1_200_000));
            fsyncSync(others);
          }
          closeSync(file);
          closeSync(others);
          // Little more stays free than a backup takes.
          const { bavail, bsize } = statfsSync(folder);
          const film = randomBytes(1_000_000);
          const large = openSync(join(folder, "film"), "w");
          const room = size === "1M" ? 380e6 : 120e6;
          for (let i = 0; i < (bavail * bsize - room) / 1e6; i++) {
            writeSync(large, film);
          }
          closeSync(large);
        });
        const files = () => {
          let all = "";
          change((folder) => {
            rmSync(join(folder, "snakeden"), { recursive: true, force: true });
            all = sh([
              ...["sh", "-c"],
              'cd "$1" && find . -type f -exec sha256sum {} + | sort',
              ...["sh", folder],
            ]);
          });
          return all;
        };
        const before = files();
        expect(before.split("\n").length).toBeGreaterThan(count / 2);
        exfat.leaveOpen();
        lab.plugIn(usb);
        expect((await backUp()).succeeded).toBe(true);
        expect((await backUp()).succeeded).toBe(true);
        expect(files()).toBe(before);
      },
    );
  });

  test.skipIf(!hasExfat)("a disk with exFAT and 4 TB is used", async () => {
    // The file of it only takes what is written to it.
    const usb = lab.addDisk("large", "exfat", "4T");
    lab.plugIn(usb);
    lab.configure(`
[[backup.target]]
name = "Large disk"
kind = "disk"
uuid = "${usb.uuid}"
`);
    expect((await lab.backups.backUp("Large disk")).succeeded).toBe(true);
    expect((await lab.backups.backUp("Large disk")).succeeded).toBe(true);
  });

  test("a disk without a journal that nobody checks is only read", async () => {
    const usb = lab.addDisk("old", "ext2", "100M");
    lab.plugIn(usb);
    lab.configure(`
[[backup.target]]
name = "Old disk"
kind = "disk"
uuid = "${usb.uuid}"
`);
    const before = hashOf(usb.device);
    await expect(lab.backups.backUp("Old disk")).rejects.toThrow(
      'The disk "Old disk" has a format that backups can\'t be written to.',
    );
    await lab.backups.list();
    expect(hashOf(usb.device)).toBe(before);
  });

  test("a full target says so, and goes on when there is space again", async () => {
    lab.configure(lab.target());
    await lab.backups.backUp("Vault");
    const { bavail, bsize } = statfsSync(lab.pool);
    writeFileSync(
      join(lab.pool, "other"),
      Buffer.alloc(bavail * bsize - 60_000_000),
    );
    fill(120);
    await expect(lab.backups.backUp("Vault")).rejects.toThrow(
      '"Vault" is full. Free up some space there, or keep fewer backups.',
    );
    expect(lab.leftovers()).toEqual([]);
    const [list] = await lab.backups.list();
    expect(list!.backups).toHaveLength(2);
    rmSync(join(lab.pool, "other"));
    expect((await lab.backups.backUp("Vault")).succeeded).toBe(true);
    await lab.backups.check("Vault");
  });

  test("old backups go away, but never when the date is wrong", async () => {
    lab.configure(lab.target("Vault", "keep = { daily = 3, monthly = 2 }"));
    const vault = join(lab.pool, "vault");
    await lab.backups.backUp("Vault");
    const save = (time: string, tag = "app:wiki") =>
      lab.restic(
        vault,
        ...["backup", "--host", "home", "--tag", tag, "--time", time],
        lab.data("wiki"),
      );
    for (const day of [1, 2, 3, 4, 5]) save(`2020-01-0${day} 03:00:00`);
    save("2019-12-31 03:00:00");
    save("2019-11-30 03:00:00");
    save("2020-01-01 03:00:00", "app:gone");
    save("2020-01-01 03:00:00", "by-hand");
    const halfWritten = join(vault, "data", "00", `${"a".repeat(64)}-tmp-123`);
    writeFileSync(halfWritten, "half");

    const days = async (app: string) => {
      const [list] = await lab.backups.list({ item: { kind: "app", app } });
      return list!.backups.map(({ at }) => at.slice(0, 10));
    };
    const today = new Date().toISOString().slice(0, 10);
    aWeekLater();
    await lab.backups.backUp("Vault");
    expect(await days("wiki")).toEqual([today, "2020-01-05", "2020-01-04"]);
    // An app that isn't here any more keeps its last ones.
    expect(await days("gone")).toEqual(["2020-01-01"]);
    expect(lab.restic(vault, "snapshots", "--tag", "by-hand")).toContain(
      "1 snapshots",
    );
    expect(existsSync(halfWritten)).toBe(false);

    save("2099-01-01 03:00:00");
    for (const day of [6, 7, 8]) save(`2020-01-0${day} 03:00:00`);
    aWeekLater();
    await lab.backups.backUp("Vault");
    expect(await days("wiki")).toHaveLength(8);
    const { alerts } = await targetOf();
    expect(alerts).toEqual([expect.objectContaining({ kind: "clock" })]);
    const [list] = await lab.backups.list();
    const [good] = list!.backups.filter((one) => !one.isFromFuture);
    await expect(lab.backups.removeFuture("Vault", [good!.id])).rejects.toThrow(
      "Only backups that are dated in the future",
    );
    await lab.backups.removeFuture("Vault", alerts[0]!.backups!);
    expect((await targetOf()).alerts).toEqual([]);
    expect(await days("wiki")).toHaveLength(7);
  });

  test("files that can't be read don't make a good backup", async () => {
    lab.configure(lab.target());
    await lab.backups.backUp("Vault");
    // Something takes a file out of the snapshot after it was counted.
    lab.start({
      run: async (command, options) => {
        const answer = await run(command, options);
        const isSnapshot =
          command[1] === "subvolume" && command[2] === "snapshot";
        if (isSnapshot) {
          const view = command.at(-1)!;
          sh(["btrfs", "property", "set", view, "ro", "false"]);
          setTimeout(() => rmSync(join(view, "db", "written-by")), 100);
        }
        return answer;
      },
    });
    writeFileSync(lab.data("wiki", "more"), "more");
    await expect(lab.backups.backUp("Vault")).rejects.toThrow(
      /wiki: \d files were saved, but there should be \d/,
    );
    const [list] = await lab.backups.list({
      item: { kind: "app", app: "wiki" },
    });
    expect(
      list!.backups.map(({ isIncomplete }) => isIncomplete === true),
    ).toEqual([true, false]);
    const { items } = await lab.backups.report();
    const good = items[0]!.backups[0]!.at!;
    expect(Date.parse(good)).toBeLessThan(Date.parse(list!.backups[0]!.at));
  });

  test("one at a time, and a restart of the system comes first", async () => {
    lab.configure(lab.target("Vault", "upload_limit = 5000"));
    fill(60);
    const { going } = await beginBackup();
    await expect(lab.backups.backUp("Vault")).rejects.toThrow(
      "Something else runs there",
    );
    const release = await lab.backups.hold();
    await expect(going).rejects.toThrow("A new one starts by itself.");
    expect(lab.leftovers()).toEqual([]);
    const target = await targetOf();
    expect(target.last!.interrupted).toBe(true);
    expect(Date.parse(target.nextAt!)).toBeLessThanOrEqual(Date.now());
    await expect(lab.backups.backUp("Vault")).rejects.toThrow("restarted");
    release();
    lab.configure(lab.target());
    // The first good backup is followed by a test.
    await watchUntil(
      "a backup by itself and a test of it",
      ({ targets: [target] }) => target!.test !== undefined,
    );

    lab.configure(lab.target("Vault", "upload_limit = 5000"));
    fill(60);
    const { going: again } = await beginBackup();
    await lab.backups.stop("Vault");
    await expect(again).rejects.toThrow("Somebody stopped it.");
    // It waits for its next time, because somebody wanted it so.
    expect(Date.parse((await targetOf()).nextAt!)).toBeGreaterThan(Date.now());
  });

  test("a scheduled backup tests a restore again after a month", async () => {
    lab.configure(
      lab.target().replace('schedule = "0 3 1 1 *"', 'schedule = "0 3 * * *"'),
    );
    const past = new Date(Date.now() - 31 * 86_400_000).toISOString();
    const state = () => new BackupState(backupLayoutOf(lab.root));
    state().updateTarget("Vault", { since: past });
    lab.start();
    await watchUntil(
      "the first scheduled backup and restore test",
      ({ targets: [target] }) => target?.test?.succeeded === true,
    );

    // Make the backup and restore test due again without changing restic's clock.
    const previous = state().target("Vault");
    expect(previous.test?.succeeded).toBe(true);
    state().updateTarget("Vault", {
      endedAt: past,
      test: { ...previous.test!, at: past },
    });
    lab.start();
    const report = await watchUntil(
      "a new backup and its monthly restore test",
      ({ targets: [target] }) =>
        target?.test?.succeeded === true && target.test.at > past,
    );
    const target = report.targets[0]!;
    expect(target.last?.succeeded).toBe(true);
    expect(target.last?.startedAt).not.toBe(previous.startedAt);
    expect(target.alerts).toEqual([]);
    expect(lab.leftovers()).toEqual([]);
  });

  test("a restart in the very first moment leaves nothing half made", async () => {
    lab.configure(lab.target());
    const vault = join(lab.pool, "vault");
    const keys = () =>
      existsSync(join(vault, "keys"))
        ? readdirSync(join(vault, "keys")).filter((name) => name.length === 64)
        : [];
    for (let i = 0; i < 3; i++) {
      rmSync(vault, { recursive: true, force: true });
      rmSync(join(lab.root, "backup", "state.json"), { force: true });
      lab.start();
      const going = lab.backups.backUp("Vault").catch(String);
      // Restic needs the key and the config, and writes one right after the other.
      const deadline = performance.now() + 60_000;
      while (keys().length === 0 && performance.now() < deadline)
        await Bun.sleep(0);
      const release = await lab.backups.hold();
      expect(await going).toContain("A new one starts by itself.");
      release();
      expect(await lab.backups.backUp("Vault")).toMatchObject({
        succeeded: true,
      });
    }
  });

  test("somebody can restore while a long backup runs", async () => {
    lab.configure(lab.target());
    await lab.backups.backUp("Vault");
    const [list] = await lab.backups.list({
      item: { kind: "app", app: "wiki" },
    });
    lab.configure(lab.target("Vault", "upload_limit = 5000"));
    fill(100);
    const { going } = await beginBackup();
    const { path } = await lab.backups.restoreFiles({
      ...{ target: "Vault", backup: list!.backups[0]!.id },
      path: "db/written-by",
    });
    expect(readFileSync(path, "utf8")).toBe("1\n");
    expect((await targetOf()).busy!.step).toStartWith("Backing up wiki");
    expect((await going).succeeded).toBe(true);

    // The other way round, whoever waits says so and can be stopped.
    const vault = join(lab.pool, "vault");
    const isLocked = () => lab.locks(vault).length > 0;
    let holder: Bun.Subprocess;
    // It's quick, so it may take a few times to catch it.
    for (let i = 0; ; i++) {
      if (i > 50) throw new Error("It was never caught.");
      holder = Bun.spawn(
        ["restic", "-r", vault, "--no-cache", "repair", "index"],
        {
          env: { ...process.env, RESTIC_PASSWORD: password },
          ...{ stdout: "ignore", stderr: "ignore" },
        },
      );
      while (!isLocked() && holder.exitCode === null) await Bun.sleep(1);
      holder.kill("SIGSTOP");
      if (isLocked()) break;
      holder.kill("SIGKILL");
    }
    const steps: string[] = [];
    const blocked = lab.backups
      .backUp("Vault", (step) => steps.push(step))
      .catch(String);
    await until(
      () => `a step that says so. The steps: ${steps.join(", ")}`,
      () => steps.some((step) => step.startsWith("Waiting")),
    );
    const began = performance.now();
    await lab.backups.stop("Vault");
    expect(performance.now() - began).toBeLessThan(5_000);
    expect(await blocked).toContain("Somebody stopped it.");
    holder.kill("SIGKILL");
  });
});
