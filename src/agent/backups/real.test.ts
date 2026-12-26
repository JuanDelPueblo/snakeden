import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import {
  chmodSync,
  chownSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { Lab, password } from "./test-lab.ts";
import type { Item } from "./types.ts";

const wiki: Item = { kind: "app", app: "wiki" };

/** Real btrfs, restic and SOPS. Needs root: BACKUP_TEST=1 bun test src/agent/backups */
describe.skipIf(!process.env.BACKUP_TEST)("a whole life of backups", () => {
  setDefaultTimeout(120_000);
  let lab: Lab;
  let vault: string;
  const photos = () => join(lab.pool, "photos");
  const backUp = () => lab.backups.backUp("Vault");
  const newest = async (item: Item = wiki) => {
    const [target] = await lab.backups.list({ target: "Vault", item });
    expect(target!.problem).toBeUndefined();
    return target!.backups[0]!.id;
  };
  const summaryOf = (id: string) =>
    JSON.parse(lab.restic(vault, "snapshots", "--json", id))[0].summary;

  beforeAll(async () => {
    lab = new Lab();
    vault = join(lab.pool, "vault");
    lab.configure(`
${lab.target()}
[[backup.folder]]
path = "${lab.pool}/photos"
to = ["Vault"]
`);
    await lab.install("wiki");
    writeFileSync(join(lab.root, "state.json"), '{"keys":"of the machine"}');
    mkdirSync(join(photos(), "2026"), { recursive: true });
    writeFileSync(join(photos(), "2026", "cat.jpg"), "meow");
    mkdirSync(lab.data("wiki", "pages/a, b"), { recursive: true });
    for (let i = 0; i < 200; i++) {
      writeFileSync(lab.data("wiki", `pages/${i}.txt`), `page ${i}\n`);
    }
    const odd = lab.data("wiki", "pages/a, b/what? [x]*\\ü.txt");
    writeFileSync(odd, "odd");
    // The service starts with a restrictive umask. Test the mode of the file being backed up.
    chmodSync(odd, 0o640);
    chownSync(odd, 1000, 1001);
    linkSync(odd, lab.data("wiki", "pages/hard"));
    symlinkSync("/etc/passwd", lab.data("wiki", "pages/soft"));
    writeFileSync(
      lab.data("wiki", "large"),
      crypto.getRandomValues(Buffer.alloc(3e7 / 1000)).toString("hex"),
    );
    chownSync(lab.data("wiki"), 1000, 1000);
  });
  afterAll(() => lab.remove());

  test("everything is saved, and nothing stays behind", async () => {
    const steps: string[] = [];
    const result = await lab.backups.backUp("Vault", (step) =>
      steps.push(step),
    );
    expect(result).toMatchObject({ target: "Vault", succeeded: true });
    expect(result.items.map(({ item }) => item)).toEqual([
      wiki,
      { kind: "folder", path: photos() },
      { kind: "machine" },
    ]);
    expect(steps).toContain("Backing up wiki");
    expect(lab.leftovers()).toEqual([]);

    const report = await lab.backups.report();
    expect(report.targets[0]).toMatchObject({
      goodAt: result.startedAt,
      alerts: [],
    });
    expect(report.items[0]!.backups[0]!.at).toBeString();
    expect(lab.restic(vault, "ls", "latest", "--tag", "machine")).toContain(
      "/data/state.json",
    );
    expect(existsSync(join(vault, "config"))).toBe(true);
    expect(statSync(vault).mode & 0o777).toBe(0o700);
  });

  test("the next time, only what has changed is read", async () => {
    writeFileSync(lab.data("wiki", "pages/3.txt"), "another page 3\n");
    await backUp();
    const files = readdirSync(lab.data("wiki"), {
      ...{ recursive: true, withFileTypes: true },
    }).filter((one) => one.isFile()).length;
    // The page and the manifest.
    expect(summaryOf(await newest())).toMatchObject({
      files_new: 0,
      files_changed: 2,
      files_unmodified: files - 1,
    });
    expect(
      summaryOf(await newest({ kind: "folder", path: photos() })),
    ).toMatchObject({ files_changed: 1, files_unmodified: 1 });
  });

  test("one file comes back next to the one that is there", async () => {
    const path = "pages/a, b/what? [x]*\\ü.txt";
    writeFileSync(lab.data("wiki", path), "somebody broke it");
    const from = { target: "Vault", backup: await newest(), path };
    const first = await lab.backups.restoreFiles(from);
    const second = await lab.backups.restoreFiles(from);
    const day = new Date();
    const date = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, "0")}-${String(day.getDate()).padStart(2, "0")}`;
    expect(first.path).toBe(lab.data("wiki", `${path}.restored-${date}`));
    expect(second.path).toBe(`${first.path}-2`);
    expect(readFileSync(first.path, "utf8")).toBe("odd");
    expect(statSync(first.path)).toMatchObject({ uid: 1000, gid: 1001 });
    expect(statSync(first.path).mode & 0o777).toBe(0o640);
    expect(readFileSync(lab.data("wiki", path), "utf8")).toBe(
      "somebody broke it",
    );
    expect(readdirSync(lab.data("wiki", "pages/a, b"))).toHaveLength(3);
  });

  test("a folder comes back, also when its place is gone or leads elsewhere", async () => {
    const backup = await newest();
    const outside = join(lab.folder, "outside");
    mkdirSync(outside);
    const pages = lab.data("wiki", "pages");
    renameSync(pages, lab.data("wiki", "moved"));
    symlinkSync(outside, pages);
    const from = { target: "Vault", backup, path: "pages/a, b" };
    const { path } = await lab.backups.restoreFiles(from);
    expect(path).toStartWith(lab.data("wiki", "a, b.restored-"));
    expect(readdirSync(path)).toHaveLength(1);
    expect(readdirSync(outside)).toEqual([]);
    rmSync(pages);
    renameSync(lab.data("wiki", "moved"), pages);

    const album = await lab.backups.restoreFiles({
      ...{ target: "Vault", path: "" },
      backup: await newest({ kind: "folder", path: photos() }),
    });
    // On the installed system, /mnt points to /var/mnt.
    expect(album.path).toStartWith(`${realpathSync(photos())}.restored-`);
    expect(readFileSync(join(album.path, "2026/cat.jpg"), "utf8")).toBe("meow");

    await expect(
      lab.backups.restoreFiles({ ...from, path: "pages/never-there" }),
    ).rejects.toThrow("The backup doesn't have pages/never-there.");
    await expect(
      lab.backups.restoreFiles({ ...from, path: "../../etc" }),
    ).rejects.toThrow("That isn't a path in a backup.");
    expect(
      readdirSync(lab.data("wiki")).filter((name) => name.startsWith(".")),
    ).toEqual([]);
  });

  test("a backup can be looked through", async () => {
    const backup = await newest();
    const top = await lab.backups.browse("Vault", backup, "");
    expect(top).toContainEqual(
      expect.objectContaining({ name: "large", kind: "file", bytes: 60000 }),
    );
    expect(top).toContainEqual(
      expect.objectContaining({ name: "pages", kind: "folder" }),
    );
    const pages = await lab.backups.browse("Vault", backup, "pages");
    expect(pages).toHaveLength(203);
    expect(pages.find(({ name }) => name === "soft")!.kind).toBe("other");
  });

  test("the data of an app is destroyed, and the app runs with it again", async () => {
    await backUp();
    const backup = await newest();
    const before = readFileSync(lab.data("wiki", "large"), "utf8");
    rmSync(lab.data("wiki", "pages"), { recursive: true });
    writeFileSync(lab.data("wiki", "large"), "rubbish");

    const result = await lab.backups.restoreApp({ target: "Vault", backup });
    expect(result).toMatchObject({ app: "wiki", succeeded: true });
    expect(readFileSync(lab.data("wiki", "large"), "utf8")).toBe(before);
    expect(readdirSync(lab.data("wiki", "pages"))).toHaveLength(203);
    expect(statSync(lab.data("wiki")).uid).toBe(1000);
    // Still a volume of its own, or there would be no more snapshots of it.
    expect(statSync(lab.data("wiki")).ino).toBe(256);
    const links = ["pages/hard", "pages/a, b/what? [x]*\\ü.txt"].map(
      (path) => lstatSync(lab.data("wiki", path)).ino,
    );
    expect(links[0]).toBe(links[1]!);
    expect(lab.docker.running.get("wiki")).toHaveLength(1);
    expect(lab.leftovers()).toEqual([]);

    // There is a way back from the restore too.
    const [app] = await lab.engine.list();
    expect(app!.snapshots).toHaveLength(1);
    await lab.engine.undo("wiki", result.snapshot!);
    expect(readFileSync(lab.data("wiki", "large"), "utf8")).toBe("rubbish");
    await lab.backups.restoreApp({ target: "Vault", backup });
  });

  test("an app that doesn't work with the old data stays as it is", async () => {
    // The app of a lower version can't read what a higher one has written.
    writeFileSync(lab.data("wiki", "db/written-by"), "9\n");
    await lab.backups.backUp("Vault").catch(() => {});
    const backup = await newest();
    writeFileSync(lab.data("wiki", "db/written-by"), "1\n");
    await expect(
      lab.backups.restoreApp({ target: "Vault", backup }),
    ).rejects.toThrow("The version before runs again");
    expect(readFileSync(lab.data("wiki", "db/written-by"), "utf8")).toBe("1\n");
    expect(lab.docker.running.get("wiki")).toHaveLength(1);
    expect(lab.leftovers()).toEqual([]);
    await backUp();
  });

  test("old data comes back with the version that has written it", async () => {
    await lab.install("notes", "1");
    await backUp();
    const backup = await newest({ kind: "app", app: "notes" });
    await lab.install("notes", "2");
    const image = () => lab.docker.running.get("notes")![0]!.image;
    expect(image()).toBe("wiki:2.0");
    const from = { target: "Vault", backup };
    await lab.backups.restoreApp({ ...from, version: "then" });
    expect(image()).toBe("wiki:1.0");
    expect(readFileSync(lab.data("notes", "db/written-by"), "utf8")).toBe(
      "1\n",
    );
    await lab.engine.remove("notes", { keepData: false });
  });

  test("a removed app comes back with its data", async () => {
    const backup = await newest();
    await lab.engine.remove("wiki", { keepData: false });
    expect(existsSync(lab.data("wiki"))).toBe(false);
    const { items } = await backUp();
    expect(items.map(({ item }) => item.kind)).toEqual(["folder", "machine"]);
    // Its backups stay.
    expect(await newest()).toBe(backup);
    await lab.backups.restoreApp({ target: "Vault", backup });
    expect(readdirSync(lab.data("wiki", "pages"))).toHaveLength(203);
    expect(lab.docker.running.get("wiki")).toHaveLength(1);
    await backUp();
  });

  test("an app that can't be deployed leaves nothing behind", async () => {
    await lab.install("broken");
    await backUp();
    await lab.engine.remove("broken", { keepData: false });
    const compose = "home/broken/compose.yaml";
    const file = join(lab.repo.folder, compose);
    const text = readFileSync(file, "utf8");
    lab.repo.write(compose, text.replace("wiki:1.0", "wiki:2.0-crashes"));
    lab.repo.commit();
    await lab.engine.check();
    const backup = await newest({ kind: "app", app: "broken" });
    for (let i = 0; i < 2; i++) {
      await expect(
        lab.backups.restoreApp({ target: "Vault", backup }),
      ).rejects.toThrow("The app isn't on this machine anymore.");
      expect(existsSync(lab.data("broken"))).toBe(false);
      expect(existsSync(lab.layout.removed)).toBe(false);
    }
    lab.repo.write("home/broken", undefined);
    lab.repo.commit();
    await lab.engine.check();
    expect(lab.leftovers()).toEqual([]);
  });

  test("a test restores something and compares it", async () => {
    const steps: string[] = [];
    const tested = new Set<string>();
    // It chooses one at random, but never the same one twice in a row.
    for (let i = 0; i < 30 && tested.size < 2; i++) {
      const result = await lab.backups.testRestore("Vault", (step) =>
        steps.push(step),
      );
      expect(result.succeeded).toBe(true);
      expect(result.message).toMatch(/^All \d+ files came back\.$/);
      tested.add(result.item.kind);
    }
    expect([...tested].sort()).toEqual(["app", "folder"]);
    expect(steps).toContain("Comparing it");
    expect(lab.leftovers()).toEqual([]);
  });

  test("restic and the password are enough to get everything back", () => {
    const place = join(lab.folder, "by-hand");
    lab.restic(
      vault,
      "restore",
      "latest",
      "--tag",
      "app:wiki",
      "--verify",
      "--exclude-xattr",
      "security.selinux",
      "--target",
      place,
    );
    expect(readdirSync(join(place, "data", "pages"))).toHaveLength(203);
    const manifest = JSON.parse(
      readFileSync(join(place, "snakeden.json"), "utf8"),
    );
    expect(manifest).toMatchObject({
      machine: "home",
      item: { kind: "app", app: "wiki" },
      app: { name: "Wiki", images: [{ image: "wiki:1.0" }, {}] },
    });
  });

  test("damage inside of a file is found, and repaired", async () => {
    // Not in the parts that hold the names of files, which restic reads every time.
    const packs = readdirSync(join(vault, "data"), {
      ...{ recursive: true, withFileTypes: true },
    })
      .filter((one) => one.isFile())
      .map((one) => join(one.parentPath, one.name))
      .sort((a, b) => statSync(b).size - statSync(a).size);
    const bytes = readFileSync(packs[0]!);
    bytes[5000]! ^= 1;
    writeFileSync(packs[0]!, bytes);
    await expect(lab.backups.check("Vault")).rejects.toThrow(
      'Some backups in "Vault" are damaged. Repair them.',
    );
    // From now on, nothing new counts as good.
    await expect(backUp()).rejects.toThrow("the new ones can't be trusted");
    const [target] = (await lab.backups.report()).targets;
    expect(target!.alerts.map(({ kind }) => kind)).toContain("damaged");

    const repaired = await lab.backups.repair("Vault");
    expect(repaired.succeeded).toBe(true);
    await lab.backups.check("Vault");
    expect((await lab.backups.report()).targets[0]!.alerts).toEqual([]);
    expect(await lab.backups.testRestore("Vault")).toMatchObject({
      succeeded: true,
    });
    const before = readFileSync(lab.data("wiki", "large"), "utf8");
    writeFileSync(lab.data("wiki", "large"), "");
    const backup = await newest();
    await lab.backups.restoreApp({ target: "Vault", backup });
    expect(readFileSync(lab.data("wiki", "large"), "utf8")).toBe(before);
  });

  test("a file that is gone from the target is noticed by the next backup", async () => {
    const pack = readdirSync(join(vault, "data"), {
      ...{ recursive: true, withFileTypes: true },
    }).find((one) => one.isFile())!;
    rmSync(join(pack.parentPath, pack.name));
    await expect(backUp()).rejects.toThrow(
      'Some backups in "Vault" are damaged.',
    );
    await expect(backUp()).rejects.toThrow("are damaged");
    const [target] = (await lab.backups.report()).targets;
    expect(target!.alerts.map(({ kind }) => kind)).toEqual([
      "damaged",
      "failed",
    ]);
    expect((await lab.backups.repair("Vault")).succeeded).toBe(true);
    expect((await lab.backups.report()).targets[0]!.alerts).toEqual([]);
  });

  test("a new machine gets everything back", async () => {
    await lab.install("notes", "3");
    writeFileSync(lab.data("notes", "note"), "remember the milk");
    await backUp();
    await lab.install("fresh", "1");
    // The disk of the system is lost.
    for (const app of ["wiki", "notes", "fresh"]) {
      await lab.engine.remove(app, { keepData: false });
    }
    const { files } = lab;
    rmSync(join(lab.root, "state.json"));
    renameSync(lab.root, `${lab.root}.lost`);
    mkdirSync(lab.root);
    lab.startEngine();
    lab.files = files;
    const backups = lab.start();
    await backups.recover();
    await lab.engine.check();

    const steps: string[] = [];
    const result = await backups.restoreMachine("Vault", (step) =>
      steps.push(step),
    );
    expect(result.files).toEqual(["state.json"]);
    expect(
      result.apps.map(({ app, outcome }) => `${app} ${outcome}`).sort(),
    ).toEqual(["fresh no-backup", "notes restored", "wiki restored"]);
    expect(steps).toContain("wiki: Restoring the data");
    expect(readFileSync(lab.data("notes", "note"), "utf8")).toBe(
      "remember the milk",
    );
    expect(readdirSync(lab.data("wiki", "pages"))).toHaveLength(203);
    expect(readFileSync(join(lab.root, "state.json"), "utf8")).toContain(
      "of the machine",
    );
    expect([...lab.docker.running.keys()].sort()).toEqual(["notes", "wiki"]);
    // It takes up its work where the old one has stopped.
    expect((await backups.backUp("Vault")).succeeded).toBe(true);
    const summary = summaryOf(await newest());
    expect(summary.data_added).toBeLessThan(100_000);
    expect(await backups.restoreMachine("Vault")).toEqual({
      apps: [{ app: "fresh", outcome: "no-backup" }],
      files: [],
    });
  });

  test("no secret is in what the machine keeps or says", async () => {
    const state = readFileSync(join(lab.root, "backup", "state.json"), "utf8");
    const report = JSON.stringify(await lab.backups.report());
    expect(state + report).not.toContain(password);
    const top = join(lab.root, "backup");
    for (const one of readdirSync(top, {
      ...{ recursive: true, withFileTypes: true },
    })) {
      if (!one.isFile()) continue;
      const path = join(one.parentPath, one.name);
      expect(readFileSync(path, "utf8"), path).not.toContain(password);
    }
  });
});
