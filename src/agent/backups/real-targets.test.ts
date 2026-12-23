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
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statfsSync,
  writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { run } from "../run.ts";
import { Lab, password, sh, type TestDisk } from "./test-lab.ts";
import type { BackupsReport } from "./types.ts";

/** Real restic and rclone, and disks that go away. Needs root. */
describe.skipIf(!process.env.BACKUP_TEST)("targets", () => {
  setDefaultTimeout(180_000);
  let lab: Lab;
  beforeEach(async () => {
    lab = new Lab({ size: "1G", poolSize: "400M" });
    await lab.install("wiki");
  });
  afterEach(() => lab.remove());

  const targetOf = async () => (await lab.backups.report()).targets[0]!;
  const fill = (megabytes: number, name = "large") => {
    for (let i = 0; i < megabytes / 10; i++) {
      writeFileSync(lab.data("wiki", `${name}-${i}`), randomBytes(1e7));
    }
  };
  /** Looks after everything by itself, until the report is as it should be. */
  async function watchUntil(
    isRight: (report: BackupsReport) => boolean,
    meanwhile?: (report: BackupsReport) => void,
  ): Promise<BackupsReport> {
    const controller = new AbortController();
    const { promise, resolve } = Promise.withResolvers<BackupsReport>();
    const watching = lab.backups.watch((report) => {
      meanwhile?.(report);
      if (isRight(report)) resolve(report);
    }, controller.signal);
    const report = await promise;
    controller.abort();
    await watching;
    return report;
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

  test("an interrupted beginning is begun again, but only when it's ours", async () => {
    lab.configure(lab.target());
    const vault = join(lab.pool, "vault");
    lab.restic(vault, "init");
    rmSync(join(vault, "config"));
    await expect(lab.backups.backUp("Vault")).rejects.toThrow(
      "has only a part of what belongs there",
    );
    // The second time, this machine has been there before.
    expect((await lab.backups.backUp("Vault")).succeeded).toBe(true);
    expect(readdirSync(vault).join()).toContain("keys.unfinished-");

    // With data in it, it's left alone.
    await lab.backups.backUp("Vault");
    rmSync(join(vault, "config"));
    rmSync(join(lab.root, "backup", "state.json"));
    lab.start();
    for (let i = 0; i < 2; i++) {
      await expect(lab.backups.backUp("Vault")).rejects.toThrow(
        "has only a part of what belongs there",
      );
    }
  });

  test("only the lock of somebody else is in the way", async () => {
    lab.configure(lab.target());
    await lab.backups.backUp("Vault");
    const vault = join(lab.pool, "vault");
    const locks = () => readdirSync(join(vault, "locks"));
    fill(50);
    /** Restic is killed in the middle of something. */
    const lock = async (host: string) => {
      const script = `hostname ${host} && exec restic -r ${vault} --no-cache --limit-upload 100 backup ${lab.data("wiki")}`;
      const holder = Bun.spawn(["unshare", "--uts", "sh", "-c", script], {
        env: { ...process.env, RESTIC_PASSWORD: password },
        ...{ stdout: "ignore", stderr: "ignore" },
      });
      while (locks().length === 0) await Bun.sleep(20);
      holder.kill("SIGKILL");
      await holder.exited;
    };
    await lock(hostname());
    expect((await lab.backups.backUp("Vault")).succeeded).toBe(true);
    expect(locks()).toEqual([]);

    await lock("other-computer");
    await expect(lab.backups.backUp("Vault")).rejects.toThrow(
      'The computer "other-computer" uses the backups in "Vault"',
    );
    expect(locks()).toHaveLength(1);
  });

  test("rclone keeps the sign-in that it has got, until Git has a new one", async () => {
    const remote = join(lab.folder, "cloud");
    mkdirSync(remote);
    const config = (token: string) =>
      `[cloud]\ntype = alias\nremote = ${remote}\ntoken = {"access_token":"${token}"}\n`;
    const toml = `
[[backup.target]]
name = "Cloud"
kind = "rclone"
path = "cloud:backups/home"
schedule = "0 3 1 1 *"
upload_limit = 100000
`;
    const secrets = { BACKUP_PASSWORD: password };
    lab.configure(toml, secrets, config("first-token"));
    expect((await lab.backups.backUp("Cloud")).succeeded).toBe(true);
    expect(existsSync(join(remote, "backups/home/config"))).toBe(true);

    const own = join(lab.root, "backup", "rclone.conf");
    writeFileSync(own, config("refreshed-token"));
    lab.start();
    await lab.backups.backUp("Cloud");
    expect(readFileSync(own, "utf8")).toContain("refreshed-token");
    lab.configure(toml, secrets, config("second-token"));
    await lab.backups.backUp("Cloud");
    expect(readFileSync(own, "utf8")).toContain("second-token");

    const [list] = await lab.backups.list({
      item: { kind: "app", app: "wiki" },
    });
    expect(list!.backups).toHaveLength(3);
    const backup = list!.backups[0]!.id;
    rmSync(lab.data("wiki", "db"), { recursive: true });
    await lab.backups.restoreApp({ target: "Cloud", backup });
    expect(existsSync(lab.data("wiki", "db/written-by"))).toBe(true);

    lab.configure(
      toml.replace("cloud:", "other:"),
      secrets,
      config("second-token"),
    );
    await expect(lab.backups.backUp("Cloud")).rejects.toThrow(
      "rclone.conf doesn't have the remote",
    );
  });

  test("a server for restic asks for a user", async () => {
    const remote = join(lab.folder, "server");
    mkdirSync(remote);
    const port = 20_000 + Math.floor(Math.random() * 20_000);
    const server = () =>
      Bun.spawn(
        [
          ...["rclone", "serve", "restic", remote],
          ...["--addr", `127.0.0.1:${port}`, "--user", "home"],
          ...["--pass", "server-password", "--config", "/dev/null"],
        ],
        { stdout: "ignore", stderr: "ignore" },
      );
    let running = server();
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
      await Bun.sleep(500);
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
      running = server();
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
    expect(await going).toContain("It starts again by itself.");
  });

  describe("a disk", () => {
    let usb: TestDisk;
    const toml = () => `
[[backup.target]]
name = "USB disk"
kind = "disk"
uuid = "${usb.uuid}"
every = "30d"
`;
    beforeEach(() => {
      usb = lab.addDisk("usb", "ext4", "500M");
      lab.configure(toml());
    });

    test("is backed up to when somebody plugs it in", async () => {
      await expect(lab.backups.backUp("USB disk")).rejects.toThrow(
        'The disk "USB disk" isn\'t plugged in.',
      );
      const steps = new Set<string>();
      let isPluggedIn = false;
      const report = await watchUntil(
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
      expect(readdirSync(join(look, "snakeden", "home"))).toContain("config");
      sh(["umount", look]);
      const [list] = await lab.backups.list();
      expect(list!.backups).toHaveLength(2);
      expect(lab.leftovers()).toEqual([]);
    });

    test("can be pulled out in the middle of a backup", async () => {
      lab.plugIn(usb);
      await lab.backups.backUp("USB disk");
      fill(150);
      const going = lab.backups.backUp("USB disk").catch(String);
      const place = join(lab.places, usb.uuid, "snakeden", "home", "data");
      const size = () =>
        existsSync(place) ? sh(["du", "-s", place]).split("\t")[0] : 0;
      while (Number(size()) < 40_000) await Bun.sleep(20);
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
      expect(await lab.backups.backUp("USB disk")).toMatchObject({
        succeeded: true,
      });
      await lab.backups.check("USB disk");
      const [list] = await lab.backups.list({
        item: { kind: "app", app: "wiki" },
      });
      expect(list!.backups).toHaveLength(2);
      const before = readFileSync(lab.data("wiki", "large-3"));
      fill(150);
      const backup = list!.backups[0]!.id;
      await lab.backups.restoreApp({ target: "USB disk", backup });
      expect(readFileSync(lab.data("wiki", "large-3")).equals(before)).toBe(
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
        /can't be opened|can't read the file system/,
      );
      expect(lab.leftovers()).toEqual([]);
    });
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
      '"Vault" is full. Free some space there, or keep fewer backups.',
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

    const aWeekLater = () => {
      const path = join(lab.root, "backup", "state.json");
      const state = JSON.parse(readFileSync(path, "utf8"));
      delete state.targets[0].prunedAt;
      writeFileSync(path, JSON.stringify(state));
      lab.start();
    };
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
    expect((await targetOf()).alerts).toEqual([
      expect.objectContaining({ kind: "clock" }),
    ]);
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
      /wiki: There are \d files, but \d were saved/,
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
    const going = lab.backups.backUp("Vault").catch(String);
    await Bun.sleep(3_000);
    await expect(lab.backups.backUp("Vault")).rejects.toThrow(
      "Something else runs there",
    );
    const release = await lab.backups.hold();
    expect(await going).toContain("It starts again by itself.");
    expect(lab.leftovers()).toEqual([]);
    const target = await targetOf();
    expect(target.last!.interrupted).toBe(true);
    expect(Date.parse(target.nextAt!)).toBeLessThanOrEqual(Date.now());
    await expect(lab.backups.backUp("Vault")).rejects.toThrow("restarted");
    release();
    lab.configure(lab.target());
    // The first good backup is followed by a test.
    await watchUntil(({ targets: [target] }) => target!.test !== undefined);

    lab.configure(lab.target("Vault", "upload_limit = 5000"));
    fill(60);
    const again = lab.backups.backUp("Vault").catch(String);
    await Bun.sleep(3_000);
    await lab.backups.stop("Vault");
    expect(await again).toContain("Somebody stopped it.");
    // It waits for its next time, because somebody wanted it so.
    expect(Date.parse((await targetOf()).nextAt!)).toBeGreaterThan(Date.now());
  });

  test("somebody can restore while a long backup runs", async () => {
    lab.configure(lab.target());
    await lab.backups.backUp("Vault");
    const [list] = await lab.backups.list({
      item: { kind: "app", app: "wiki" },
    });
    lab.configure(lab.target("Vault", "upload_limit = 5000"));
    fill(100);
    const going = lab.backups.backUp("Vault");
    await Bun.sleep(3_000);
    const { path } = await lab.backups.restoreFiles({
      ...{ target: "Vault", backup: list!.backups[0]!.id },
      path: "db/written-by",
    });
    expect(readFileSync(path, "utf8")).toBe("1\n");
    expect((await targetOf()).busy!.step).toStartWith("Backing up wiki");
    expect((await going).succeeded).toBe(true);
  });
});
