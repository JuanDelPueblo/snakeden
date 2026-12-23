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
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { run, type Run } from "../run.ts";
import { tagOf } from "./layout.ts";
import { Lab, sh } from "./test-lab.ts";
import type { Item } from "./types.ts";

const wiki: Item = { kind: "app", app: "wiki" };

/** Kills at every moment, with real programs that live on for a while. Needs root. */
describe.skipIf(!process.env.BACKUP_TEST)("interruptions", () => {
  setDefaultTimeout(1_800_000);
  let lab: Lab;
  let vault: string;
  let statePath: string;
  beforeEach(async () => {
    lab = new Lab({ size: "1G", poolSize: "1G" });
    vault = join(lab.pool, "vault");
    statePath = join(lab.root, "backup", "state.json");
    mkdirSync(join(lab.pool, "photos"));
    writeFileSync(join(lab.pool, "photos", "cat.jpg"), "meow");
    lab.configure(`
${lab.target()}
[[backup.folder]]
path = "${lab.pool}/photos"
to = ["Vault"]
`);
    await lab.install("wiki");
  });
  afterEach(() => lab.remove());

  /** Backs up in another process that dies. Answers with where, or undefined when it was done before. */
  async function backUpAndDie(kill: [number, number]) {
    const child = Bun.spawn(
      [process.execPath, join(import.meta.dir, "test-agent.ts")],
      {
        stdin: new Response(
          JSON.stringify({
            ...lab.options(),
            ...{ engine: undefined, folders: undefined },
            ...{ files: lab.files, target: "Vault", kill },
          }),
        ),
        ...{ stdout: "pipe", stderr: "pipe" },
      },
    );
    const [out, error] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    await child.exited;
    if (out.endsWith("done\n")) return undefined;
    if (child.signalCode !== "SIGKILL") throw new Error(out + error);
    return out.trim();
  }

  /** So that the next run also does what it does once a week. */
  function aWeekLater() {
    const state = JSON.parse(readFileSync(statePath, "utf8"));
    for (const target of state.targets) {
      delete target.prunedAt;
      if (target.checkedAt) target.checkedAt = "2020-01-01T00:00:00.000Z";
    }
    writeFileSync(statePath, JSON.stringify(state));
  }

  /** What the machine calls good has to be there. */
  async function requireGood() {
    const { targets } = JSON.parse(readFileSync(statePath, "utf8"));
    if (!existsSync(join(vault, "config"))) {
      expect(targets[0]?.good ?? []).toEqual([]);
      return;
    }
    const known: { time: string; tags: string[] }[] = JSON.parse(
      lab.restic(vault, "snapshots", "--json", "--no-lock") || "[]",
    );
    for (const { item, at } of targets[0]?.good ?? []) {
      const found = known.filter(
        ({ time, tags }) =>
          tags.join() === tagOf(item) && Date.parse(time) >= Date.parse(at),
      );
      expect(found.length, `${tagOf(item)} of ${at}`).toBeGreaterThan(0);
    }
  }

  test.each([
    ["just before a program starts", 0],
    ["while a program works", 150],
  ])("a kill %s", async (_, afterMs) => {
    const places: string[] = [];
    // The very first run makes the repository, and the later ones only open it.
    const firstOnes = [1, 2, 3, 4, 5].map((at) => ({ at, isFirst: true }));
    const laterOnes = Array.from({ length: 100 }, (_, i) => ({ at: i + 1 }));
    for (const { at, isFirst } of [...firstOnes, ...laterOnes] as {
      at: number;
      isFirst?: true;
    }[]) {
      if (isFirst) {
        rmSync(vault, { recursive: true, force: true });
        rmSync(statePath, { force: true });
      } else if (at === 1) {
        await lab.start().backUp("Vault");
      }
      if (existsSync(statePath)) aWeekLater();
      writeFileSync(lab.data("wiki", `page-${at}`), randomBytes(2_000_000));
      const place = await backUpAndDie([at, afterMs]);
      places.push(place ?? "done");
      const backups = lab.start();
      await backups.recover();
      const where = `killed at ${at}: ${place}`;
      expect(lab.leftovers(), where).toEqual([]);
      const { out } = await run(["ps", "-eo", "args"]);
      expect(out, where).not.toContain(vault);
      await requireGood();
      // Every few times, the next one gets to its end.
      if (isFirst || at % 5 === 0 || !place) {
        const next = await backups.backUp("Vault").catch(String);
        if (isFirst && String(next).includes("empty the folder")) {
          // It was killed while it made the repository, and then a person has to look.
          rmSync(vault, { recursive: true });
          await backups.backUp("Vault");
        } else {
          expect(next, where).toMatchObject({ succeeded: true });
        }
      }
      if (!place && !isFirst) break;
    }
    const all = places.join("\n");
    for (const step of ["init", "backup", "check", "forget", "prune"]) {
      expect(all).toContain(` ${step}`);
    }
    for (const step of ["snapshot -r", "delete"]) {
      expect(all).toContain(`btrfs subvolume ${step}`);
    }
    await lab.backups.check("Vault");
    const [list] = await lab.backups.list({ item: wiki });
    const large = readFileSync(lab.data("wiki", "page-1"));
    rmSync(lab.data("wiki", "page-1"));
    const backup = list!.backups[0]!.id;
    await lab.backups.restoreApp({ target: "Vault", backup });
    expect(readFileSync(lab.data("wiki", "page-1")).equals(large)).toBe(true);
  });

  test("a kill at any moment of a restore", async () => {
    writeFileSync(lab.data("wiki", "page"), "from before");
    await lab.backups.backUp("Vault");
    const [list] = await lab.backups.list({ item: wiki });
    const backup = list!.backups[0]!.id;
    const files = lab.files;
    const saved = join(lab.folder, "state-of-app.json");
    copyFileSync(lab.layout.app("wiki").state, saved);
    const seen = new Set<string>();
    for (const what of ["app", "file"] as const) {
      for (let at = 1; ; at++) {
        writeFileSync(lab.data("wiki", "page"), "of now");
        let left = at;
        const killed = Promise.withResolvers<"killed">();
        /** Does nothing any more from a certain moment on, like a process that is gone. */
        const dying: Run = async (command, options) => {
          if (--left < 0) await new Promise(() => {});
          if (left === 0) {
            // Every second time, the program itself was still able to finish.
            if (at % 2 === 0) await run(command, options);
            killed.resolve("killed");
            await new Promise(() => {});
          }
          return await run(command, options);
        };
        const backups = lab.start({ run: dying });
        const from = { target: "Vault", backup };
        const work =
          what === "app"
            ? backups.restoreApp(from)
            : backups.restoreFiles({ ...from, path: "page" });
        const ended = await Promise.race([work, killed.promise]);

        const engine = lab.startEngine();
        await engine.recover();
        lab.files = files;
        await lab.start().recover();
        const where = `${what}, killed at ${at}`;
        expect(lab.leftovers(), where).toEqual([]);
        const now = readFileSync(lab.data("wiki", "page"), "utf8");
        expect(["from before", "of now"], where).toContain(now);
        seen.add(`${what} ${now}`);
        const names = sh(["ls", "-A", lab.data("wiki")]);
        expect(names, where).not.toContain(".restoring-");
        const [app] = await engine.list();
        expect(app!.state, where).toBe("running");
        if (ended !== "killed") break;
      }
    }
    expect([...seen].sort()).toEqual([
      ...["app from before", "app of now", "file of now"],
    ]);
  });
});
