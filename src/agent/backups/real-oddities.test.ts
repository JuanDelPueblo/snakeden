import {
  afterEach,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import {
  chownSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statfsSync,
  statSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { run, type Run } from "../run.ts";
import { FakeZfs } from "./fake-zfs.ts";
import { ZfsFolders } from "./frozen.ts";
import { Lab, sh } from "./test-lab.ts";
import type { BackupDiffers } from "./types.ts";

/** What went wrong once, or could. Needs root. */
describe.skipIf(!process.env.BACKUP_TEST)("odd things", () => {
  setDefaultTimeout(180_000);
  let lab: Lab;
  beforeEach(async () => {
    lab = new Lab();
    lab.configure(lab.target());
    await lab.install("wiki");
    mkdirSync(lab.data("wiki", "pages"));
    writeFileSync(lab.data("wiki", "pages/1"), "one");
  });
  afterEach(() => lab.remove());

  const backUp = () => lab.backups.backUp("Vault");
  const newest = async () => {
    const [list] = await lab.backups.list({
      item: { kind: "app", app: "wiki" },
    });
    return list!.backups[0]!;
  };
  const random = (path: string, megabytes: number) =>
    sh([
      ...["dd", "if=/dev/urandom", `of=${path}`, "bs=1M", `count=${megabytes}`],
    ]);
  /** With something else in the way of each start of restic. */
  const around =
    (before: (command: string[]) => Promise<void> | void): Run =>
    async (command, options) => {
      if (command.includes("restic")) await before(command);
      return await run(command, options);
    };

  test("names with any sign in them", async () => {
    for (const name of ["👩‍💻 notes.md", "A title\u2028second line.html"]) {
      writeFileSync(lab.data("wiki", `pages/${name}`), "x");
    }
    expect((await backUp()).succeeded).toBe(true);
    const { id: backup } = await newest();
    await lab.backups.restoreApp({ target: "Vault", backup });
    expect(readdirSync(lab.data("wiki", "pages"))).toHaveLength(3);
    expect((await lab.backups.testRestore("Vault")).succeeded).toBe(true);
  });

  test("a file with holes is larger than the disk", async () => {
    const file = lab.data("wiki", "db.mdb");
    writeFileSync(file, "abc");
    truncateSync(file, 3e9);
    await backUp();
    const { id: backup } = await newest();
    rmSync(file);
    const from = { target: "Vault", backup };
    await lab.backups.restoreApp(from);
    const { path } = await lab.backups.restoreFiles({
      ...from,
      path: "db.mdb",
    });
    for (const one of [file, path]) {
      expect(statSync(one).size).toBe(3e9);
      expect(statSync(one).blocks * 512).toBeLessThan(10e6);
    }
  });

  test("an app that can't be saved is a problem, and the others are saved", async () => {
    await lab.install("notes");
    await lab.install("empty");
    await backUp();
    writeFileSync(lab.layout.app("wiki").state, "");
    sh(["btrfs", "subvolume", "delete", lab.data("empty")]);
    const words = await backUp().catch(String);
    expect(words).toContain("wiki.json is damaged");
    expect(words).toContain(`empty: The data of this app isn't in`);
    const { items, targets } = await lab.backups.report();
    expect(items.map(({ name, problem }) => [name, !!problem])).toEqual([
      ["Wiki", true],
      ["Wiki", false],
      ["wiki", true],
    ]);
    const saved = targets[0]!.last!.items.filter(({ backup }) => backup);
    expect(saved.map(({ item }) => item)).toEqual([
      { kind: "app", app: "notes" },
      { kind: "machine" },
    ]);
  });

  test("a volume inside of the data", async () => {
    sh(["btrfs", "subvolume", "create", lab.data("wiki", "inner")]);
    writeFileSync(lab.data("wiki", "inner/precious"), "1");
    await expect(backUp()).rejects.toThrow("There are btrfs subvolumes in");
    const { id: backup, isIncomplete } = await newest();
    expect(isIncomplete).toBe(true);
    const steps: string[] = [];
    await expect(
      lab.backups.restoreApp({ target: "Vault", backup }, (step) =>
        steps.push(step),
      ),
    ).rejects.toThrow("There are btrfs subvolumes in");
    expect(steps).toEqual(["Looking at the backup"]);
    expect(readFileSync(lab.data("wiki", "inner/precious"), "utf8")).toBe("1");
  });

  test("an app can't lead a restore out of its data", async () => {
    const outside = join(lab.folder, "outside");
    mkdirSync(join(outside, "cron.d"), { recursive: true });
    writeFileSync(join(outside, "cron.d/evil"), "what was there before");
    const pages = lab.data("wiki", "pages");
    mkdirSync(join(pages, "cron.d"));
    for (let i = 0; i < 300; i++) {
      writeFileSync(join(pages, "cron.d", `${i}`), "x".repeat(5000));
    }
    writeFileSync(join(pages, "cron.d/evil"), "* * * * * root id");
    chownSync(pages, 1000, 1000);
    await backUp();
    const { id: backup } = await newest();
    // It has its folder open, as a container has by its mount.
    const attack = `
import os
fd = os.open(${JSON.stringify(pages)}, os.O_DIRECTORY)
os.setgid(1000); os.setuid(1000)
print("ready", flush=True)
k = 0
while True:
  for n in os.listdir(fd):
    if n.startswith(".restoring-") and not os.path.islink("/proc/self/fd/%d/%s" % (fd, n)):
      k += 1
      try:
        os.rename(n, "moved%d" % k, src_dir_fd=fd, dst_dir_fd=fd)
        os.symlink(${JSON.stringify(outside)}, n, dir_fd=fd)
        print("swapped", flush=True)
      except OSError: pass
`;
    const attacker = Bun.spawn(["python3", "-I", "-c", attack], {
      stdout: "pipe",
    });
    const reader = attacker.stdout.getReader();
    await reader.read();
    const from = { target: "Vault", backup, path: "pages/cron.d" };
    for (let i = 0; i < 3; i++) {
      await lab.backups.restoreFiles(from).catch(() => {});
    }
    // It did what it could.
    const { value } = await reader.read();
    expect(new TextDecoder().decode(value)).toContain("swapped");
    attacker.kill("SIGKILL");
    expect(sh(["find", outside, "-type", "f"]).trim()).toBe(
      join(outside, "cron.d/evil"),
    );
    expect(readFileSync(join(outside, "cron.d/evil"), "utf8")).toBe(
      "what was there before",
    );
    expect(statSync(join(outside, "cron.d")).uid).toBe(0);
  });

  test("one file that can't be read", async () => {
    const mark = `UNREADABLE-BLOCK-${"z".repeat(8000)}`;
    writeFileSync(lab.data("wiki", "pages/bad"), mark.repeat(4));
    sh(["sync"]);
    const image = join(lab.folder, "system.img");
    const [offset] = sh([
      ...["grep", "-abo", "-m1", "UNREADABLE-BLOCK-", image],
    ]).split(":");
    sh([
      ...["dd", "if=/dev/zero", `of=${image}`, "bs=1", "count=16"],
      ...[`seek=${offset}`, "conv=notrunc"],
    ]);
    sh(["sync"]);
    writeFileSync("/proc/sys/vm/drop_caches", "3");
    expect(() => readFileSync(lab.data("wiki", "pages/bad"))).toThrow();
    await expect(backUp()).rejects.toThrow(
      /wiki: Some files couldn't be read\. .*pages\/bad/,
    );
    const { id: backup, isIncomplete } = await newest();
    expect(isIncomplete).toBe(true);
    // Everything else can come back, if somebody wants it so.
    const from = { target: "Vault", backup };
    const { difference } = await lab.backups.restoreApp(from).then(
      () => Promise.reject(),
      (error) => error as BackupDiffers,
    );
    expect(difference).toBeString();
    await lab.backups.restoreApp({ ...from, accepts: difference });
    expect(readdirSync(lab.data("wiki", "pages"))).toContain("1");
  });

  test("a machine with nothing but incomplete backups says so", async () => {
    writeFileSync(lab.data("wiki", "large"), "");
    random(lab.data("wiki", "large"), 5);
    await backUp();
    await lab.engine.remove("wiki", { keepData: false });
    const data = join(lab.pool, "vault", "data");
    const [pack] = readdirSync(data, {
      ...{ recursive: true, withFileTypes: true },
    })
      .filter((one) => one.isFile())
      .map((one) => join(one.parentPath, one.name))
      .sort((a, b) => statSync(b).size - statSync(a).size);
    const bytes = readFileSync(pack!);
    bytes[5000]! ^= 1;
    writeFileSync(pack!, bytes);
    await lab.backups.repair("Vault");

    const { id: backup, isIncomplete } = await newest();
    expect(isIncomplete).toBe(true);
    const { apps } = await lab.backups.restoreMachine("Vault");
    expect(apps).toMatchObject([{ app: "wiki", outcome: "incomplete" }]);
    const [, accepts] = /^(.*) Restore it only/.exec(apps[0]!.message!)!;
    expect(accepts).toMatch(/^There should be \d+ bytes, but there are \d+\.$/);
    const from = { target: "Vault", backup };
    await expect(
      lab.backups.restoreApp({ ...from, accepts: "Whatever." }),
    ).rejects.toThrow(accepts!);
    await lab.backups.restoreApp({ ...from, accepts: accepts! });
    expect(readFileSync(lab.data("wiki", "pages/1"), "utf8")).toBe("one");
    expect(lab.docker.running.has("wiki")).toBe(true);
  });

  test("a backup from the future hides none of the newer ones", async () => {
    await backUp();
    const vault = join(lab.pool, "vault");
    const { id } = await newest();
    lab.restic(
      vault,
      ...["rewrite", "--new-time", "2099-01-01 00:00:00", "--forget", id],
    );
    writeFileSync(lab.data("wiki", "pages/new"), "newest work");
    await backUp();
    const [target] = (await lab.backups.report()).targets;
    expect(target!.alerts).toMatchObject([
      { kind: "clock", backups: [expect.any(String)] },
    ]);
    await lab.engine.remove("wiki", { keepData: false });
    await lab.backups.restoreMachine("Vault");
    expect(readFileSync(lab.data("wiki", "pages/new"), "utf8")).toBe(
      "newest work",
    );
  });

  test("a check keeps nobody waiting", async () => {
    await backUp();
    let isChecking = false as boolean;
    lab.start({
      run: around(async (command) => {
        if (!command.includes("check")) return;
        isChecking = true;
        await Bun.sleep(8_000);
        isChecking = false;
      }),
    });
    const going = backUp();
    while (!isChecking) await Bun.sleep(50);
    const { id: backup } = await newest();
    const from = { target: "Vault", backup, path: "pages/1" };
    await lab.backups.restoreFiles(from);
    expect(isChecking).toBe(true);
    await going;
  });

  test("a test without any space is no good test", async () => {
    const films = join(lab.pool, "films");
    mkdirSync(films);
    writeFileSync(join(films, "a"), "");
    // Real data, because holes take no space.
    random(join(films, "a"), 300);
    lab.configure(`
${lab.target("Vault", "apps = []")}
[[backup.folder]]
path = "${films}"
to = ["Vault"]
`);
    await backUp();
    const { bavail, bsize } = statfsSync(lab.root);
    sh([
      ...["fallocate", "--length", `${bavail * bsize - 250e6}`],
      join(lab.root, "fill"),
    ]);
    const result = await lab.backups.testRestore("Vault");
    expect(result).toMatchObject({
      succeeded: false,
      message: "The disk of this machine has too little space for that.",
    });
    const [target] = (await lab.backups.report()).targets;
    expect(target!.alerts).toMatchObject([{ kind: "test" }]);
  });

  test("something else that is mounted in a folder is named", async () => {
    const zfs = new FakeZfs();
    zfs.add("tank", "filesystem");
    zfs.mounts.push({ source: "tank", target: lab.pool });
    const usb = join(lab.pool, "photos", "usb");
    mkdirSync(usb, { recursive: true });
    sh(["mount", "-t", "tmpfs", "none", usb]);
    const folders = new ZfsFolders(zfs.run);
    const to = join(lab.folder, "to");
    expect(await folders.take(join(lab.pool, "photos"), to, "a")).toBe(
      `Something else is mounted at ${usb}, so it isn't in the backup.`,
    );
    sh(["umount", usb]);
  });

  test("when the disk of the machine is full, the target isn't blamed", async () => {
    random(lab.data("wiki", "large"), 30);
    const fill = join(lab.root, "fill");
    Bun.spawnSync(["dd", "if=/dev/zero", `of=${fill}`, "bs=1M"]);
    sh(["truncate", "--size", "-12M", fill]);
    Bun.spawnSync(["sync"]);
    const words = await backUp().catch(String);
    expect(words).toContain("The disk of this machine is full.");
    expect(words).not.toContain('"Vault" is full');
    rmSync(fill);
  });
});

describe.skipIf(!process.env.BACKUP_TEST)("a small target", () => {
  setDefaultTimeout(300_000);
  let lab: Lab;
  beforeEach(async () => {
    lab = new Lab({ poolSize: "300M" });
    await lab.install("wiki");
  });
  afterEach(() => lab.remove());

  test("a restore keeps what it reads while space is made", async () => {
    lab.configure(lab.target("Vault", "keep = { daily = 1 }"));
    const file = lab.data("wiki", "a");
    const fill = (megabytes: number) =>
      sh([
        ...["dd", "if=/dev/urandom", `of=${file}`, "bs=1M"],
        `count=${megabytes}`,
      ]);
    fill(60);
    const old = readFileSync(file);
    await lab.backups.backUp("Vault");
    const wiki = { item: { kind: "app", app: "wiki" } } as const;
    const [before] = await lab.backups.list(wiki);
    const backup = before!.backups[0]!.id;
    fill(60);
    await lab.backups.backUp("Vault");
    const locks = () =>
      readdirSync(join(lab.pool, "vault", "locks")).filter((name) =>
        /^[\da-f]{64}$/.test(name),
      );
    const stood = Promise.withResolvers<number>();
    // A slow line: the restore stands still for a while.
    lab.start({
      run: async (command, options) => {
        const running = run(command, options);
        if (!command.includes("restore")) return await running;
        while (locks().length === 0) await Bun.sleep(1);
        const { out } = await run(["pgrep", "-x", "restic"]);
        const pid = Number(out.trim().split("\n").at(-1));
        process.kill(pid, "SIGSTOP");
        stood.resolve(pid);
        return await running;
      },
    });
    const restoring = lab.backups.restoreFiles({
      ...{ target: "Vault", backup, path: "a" },
    });
    const pid = await stood.promise;
    fill(170);
    await expect(lab.backups.backUp("Vault")).rejects.toThrow(
      '"Vault" is full.',
    );
    expect(locks().length).toBeGreaterThan(0);
    const [list] = await lab.backups.list(wiki);
    expect(list!.backups.map(({ id }) => id)).toContain(backup);
    process.kill(pid, "SIGCONT");
    const { path } = await restoring;
    expect(readFileSync(path).equals(old)).toBe(true);
  });
});
