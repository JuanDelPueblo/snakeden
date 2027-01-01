import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run as realRun, type Run } from "../run.ts";
import { Trial } from "./debian-trial.ts";

let etc: string;
let calls: string[];
/** Which units run now. */
let active: Set<string>;
let now: number;
/** How many seconds the machine runs. */
let running: number;
/** What systemd refuses. */
let broken: string | undefined;

beforeEach(() => {
  etc = mkdtempSync(join(tmpdir(), "debian-trial-"));
  [calls, active, now, broken] = [[], new Set(), 1_800_000_000_000, undefined];
  running = 1000.5;
});
afterEach(() => rmSync(etc, { recursive: true, force: true }));

const timer = "snakeden-debian-undo.timer";
const service = "snakeden-debian-undo.service";
const run: Run = async ([, ...command]) => {
  const said = command.join(" ");
  calls.push(said);
  if (broken && said.includes(broken)) {
    return { code: 1, out: "", error: "No.\n" };
  }
  const unit = command.at(-1)!;
  if (/^(re)?start /.test(said)) active.add(unit);
  if (said.startsWith("stop ")) active.delete(unit);
  const state = active.has(unit) ? "active" : "inactive";
  return { code: 0, out: `ActiveState=${state}\n`, error: "" };
};
const trial = () =>
  new Trial({ run, etc, now: () => now, uptime: () => running });
const at = (name: string) => join(etc, name);
const read = (name: string) => readFileSync(at(name), "utf8");
const folder = "snakeden/debian-trial";

/** Writes one file as a change of a topic. */
const change = (name: string, content: string, titles = [`Change ${name}`]) =>
  trial().change(
    titles,
    [at(name)],
    async () => writeFileSync(at(name), content),
    async () => void calls.push(`load ${content}`),
  );
/** What systemd does at the next start. The rest needs a real machine. */
const undoAtStart = async () => {
  const command = ["sh", at(`${folder}/undo.sh`), "boot"];
  return existsSync(at(`${folder}/undo.sh`))
    ? await realRun(command)
    : { code: 0, out: "", error: "" };
};

test("a change waits for somebody, with everything to undo it on the disk", async () => {
  writeFileSync(at("one"), "old", { mode: 0o640 });
  await change("one", "new");
  expect(read("one")).toBe("new");
  expect(trial().current()).toEqual({
    titles: ["Change one"],
    until: new Date(now + 300_000).toISOString(),
  });
  expect(active).toEqual(new Set([timer]));
  expect(read(`systemd/system/${timer}`)).toContain("OnActiveSec=300\n");
  const boot = "snakeden-debian-undo-boot.service";
  expect(readlinkSync(at(`systemd/system/sysinit.target.wants/${boot}`))).toBe(
    at(`systemd/system/${boot}`),
  );
  // The way back is there before anything changes.
  const order = calls.filter((call) => /^(restart|load)/.test(call));
  expect(order[0]).toBe(`restart ${timer}`);
  expect(order[1]).toBe("load new");
});

test("the time to undo it doesn't begin again when systemd reads its units", async () => {
  const end = () => read(`systemd/system/${timer}`).match(/OnBootSec=(.*)/)![1];
  await change("one", "new");
  expect(end()).toBe("1300500ms");
  // Another change does begin it again, and systemd has to hear of it first.
  running += 60;
  calls.length = 0;
  await change("two", "new");
  expect(end()).toBe("1360500ms");
  const order = calls.filter((call) => /^(daemon-reload|restart)/.test(call));
  expect(order.slice(-2)).toEqual(["daemon-reload", `restart ${timer}`]);
});

test("keeping it leaves nothing behind", async () => {
  await change("one", "new");
  await trial().keep();
  expect(read("one")).toBe("new");
  expect(trial().current()).toBeUndefined();
  expect(existsSync(at(folder))).toBe(false);
  expect(existsSync(at(`systemd/system/${timer}`))).toBe(false);
  expect(active.size).toBe(0);
  await expect(trial().keep()).rejects.toThrow("is over");
});

test("the script brings back files, links and what wasn't there", async () => {
  writeFileSync(at("it's one"), "old", { mode: 0o640 });
  symlinkSync("/somewhere", at("link"));
  const paths = [at("it's one"), at("link"), at("new/file")];
  await trial().change(
    ["All"],
    paths,
    async () => {
      writeFileSync(at("it's one"), "new");
      rmSync(at("link"));
      writeFileSync(at("link"), "no link");
      mkdirSync(at("new"));
      writeFileSync(at("new/file"), "");
    },
    async () => {},
  );
  const { code, error } = await undoAtStart();
  expect([code, error]).toEqual([0, ""]);
  expect(read("it's one")).toBe("old");
  expect(statSync(at("it's one")).mode & 0o777).toBe(0o640);
  expect(readlinkSync(at("link"))).toBe("/somewhere");
  expect(existsSync(at("new/file"))).toBe(false);
  expect(existsSync(at(folder))).toBe(false);
  await expect(trial().keep()).rejects.toThrow("is over");
});

test("a second change goes back to what was there before the first", async () => {
  writeFileSync(at("one"), "old");
  await change("one", "new");
  now += 60_000;
  await change("one", "newer", ["Change one again"]);
  await change("two", "new");
  expect(trial().current()).toEqual({
    titles: ["Change one", "Change one again", "Change two"],
    until: new Date(now + 300_000).toISOString(),
  });
  await undoAtStart();
  expect(read("one")).toBe("old");
  expect(existsSync(at("two"))).toBe(false);
});

test("a change that fails goes back at once, and the ones before still wait", async () => {
  writeFileSync(at("one"), "old");
  const fail = () =>
    trial().change(
      ["Bad"],
      [at("one")],
      async () => writeFileSync(at("one"), "bad"),
      async () => {
        calls.push(`load ${read("one")}`);
        if (read("one") === "bad") throw new Error("It doesn't load.");
      },
    );
  await expect(fail()).rejects.toThrow("It doesn't load.");
  expect(read("one")).toBe("old");
  expect(calls).toContain("load old");
  expect(trial().current()).toBeUndefined();
  expect(existsSync(at(folder))).toBe(false);

  await change("one", "new");
  await expect(fail()).rejects.toThrow("It doesn't load.");
  expect(read("one")).toBe("new");
  expect(trial().current()?.titles).toEqual(["Change one"]);
});

test("when the time is over in the middle, not even the first change stays", async () => {
  writeFileSync(at("one"), "old");
  await change("one", "new");
  const late = trial().change(
    ["Late"],
    [at("one")],
    async () => {
      await undoAtStart();
      writeFileSync(at("one"), "late");
    },
    async () => {},
  );
  await expect(late).rejects.toThrow("over in the middle");
  expect(read("one")).toBe("old");
  expect(trial().current()).toBeUndefined();
});

test("nothing changes when systemd can't watch it", async () => {
  writeFileSync(at("one"), "old");
  broken = `restart ${timer}`;
  await expect(change("one", "new")).rejects.toThrow("can be undone");
  expect(read("one")).toBe("old");
  expect(trial().current()).toBeUndefined();
});

test("a script that has begun can't be stopped by keeping the change", async () => {
  await change("one", "new");
  const other = at(folder);
  writeFileSync(join(other, "undoing"), "");
  rmSync(join(other, "pending"));
  await expect(trial().keep()).rejects.toThrow("is over");
  await expect(change("one", "newer")).rejects.toThrow("being undone");
  // It goes on where it was.
  expect((await undoAtStart()).code).toBe(0);
  expect(existsSync(at("one"))).toBe(false);
});

test("a script that fails says why, and can be run again", async () => {
  writeFileSync(at("one"), "old");
  await change("one", "new");
  rmSync(at("one"));
  mkdirSync(at("one/full"), { recursive: true });
  mkdirSync(at("one/one.snakeden-undo"), { recursive: true });
  mkdirSync(at("one/one"), { recursive: true });
  rmSync(at(`${folder}/saved/0`));
  const { code, error } = await undoAtStart();
  expect(code).toBe(1);
  expect(error).toContain("Couldn't bring back");
  rmSync(at("one"), { recursive: true });
  writeFileSync(at(`${folder}/saved/0`), "old");
  expect((await undoAtStart()).code).toBe(0);
  expect(read("one")).toBe("old");
});

test("a new agent undoes what no timer watches any more", async () => {
  await change("one", "new");
  await trial().recover();
  expect(calls).not.toContain(`start --no-block ${service}`);
  active.clear();
  await trial().recover();
  expect(calls).toContain(`start --no-block ${service}`);
});

test("a new agent finishes a change that was kept", async () => {
  await change("one", "new");
  writeFileSync(at(`${folder}/kept`), "");
  rmSync(at(`${folder}/pending`));
  await trial().recover();
  expect(existsSync(at(folder))).toBe(false);
  expect(read("one")).toBe("new");
});

test("half a file of an agent that was killed doesn't stay", async () => {
  const units = "systemd/system";
  // Killed before anything changed, so a new agent only cleans up.
  mkdirSync(at(units), { recursive: true });
  mkdirSync(at(folder), { recursive: true });
  writeFileSync(at(`${units}/${service}.123.tmp`), "[Un");
  writeFileSync(at(`${units}/other.service.123.tmp`), "Not SnakeDen's");
  await trial().recover();
  expect(readdirSync(at(units))).toEqual(["other.service.123.tmp"]);
  // Killed while it changed a file, so the script does.
  writeFileSync(at("it's one"), "old");
  await change("it's one", "new");
  writeFileSync(at("it's one.123.tmp"), "ne");
  expect((await undoAtStart()).code).toBe(0);
  expect(read("it's one")).toBe("old");
  expect(existsSync(at("it's one.123.tmp"))).toBe(false);
});
