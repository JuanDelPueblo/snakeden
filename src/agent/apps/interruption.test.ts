import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Container, Docker } from "../docker/types.ts";
import { run, type Run } from "../run.ts";
import {
  allIn,
  copyAll,
  read,
  settings,
  TestMachine,
  wiki,
} from "./test-machine.ts";
import type { AppEngine } from "./types.ts";

/**
 * Lets an engine work until a certain moment, and then never again, as if its process was killed there.
 * The moments are between all that it does with other programs, with Docker, and at its own points.
 */
class Killer {
  count = 0;
  readonly at: number;
  readonly moments: string[] = [];
  readonly killed = Promise.withResolvers<"killed">();

  constructor(at = Number.POSITIVE_INFINITY) {
    this.at = at;
  }

  async moment(name: string): Promise<void> {
    this.moments.push(name);
    if (++this.count < this.at) return;
    this.killed.resolve("killed");
    await new Promise(() => {});
  }

  run: Run = async (command, options) => {
    // What only reads can be left out.
    if (command[0] !== "git") await this.moment(command.slice(0, 3).join(" "));
    return await run(command, options);
  };

  docker(docker: Docker): Docker {
    return new Proxy(docker, {
      get: (target, name) => {
        const value = Reflect.get(target, name) as unknown;
        if (typeof value !== "function") return value;
        const method = value.bind(target) as (...rest: unknown[]) => unknown;
        if (
          !["up", "down", "pull", "removeImage", "copyFromImage"].includes(
            String(name),
          )
        )
          return method;
        return async (...rest: unknown[]) => {
          await this.moment(`before ${String(name)}`);
          const answer = await method(...rest);
          await this.moment(`after ${String(name)}`);
          return answer;
        };
      },
    });
  }
}

let home: TestMachine;
beforeEach(() => {
  home = new TestMachine();
  spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  home.remove();
  spyOn(console, "error").mockRestore();
});

/** Takes the machine back to a moment, again and again. */
class SavedMachine {
  private readonly copy = join(home.folder, "saved");
  private readonly running: Map<string, Container[]>;
  private readonly images: string[];

  constructor() {
    copyAll(home.root, this.copy);
    this.running = structuredClone(home.docker.running);
    this.images = [...home.docker.images];
  }

  restore(): void {
    rmSync(home.root, { recursive: true });
    copyAll(this.copy, home.root);
    home.docker.running = structuredClone(this.running);
    home.docker.stopping.clear();
    home.docker.images.clear();
    for (const image of this.images) home.docker.images.add(image);
    home.openPorts.clear();
  }
}

/** Does something with an engine that dies at a moment. False when it was over before. */
async function dieAt(
  at: number,
  work: (engine: AppEngine) => Promise<unknown>,
): Promise<string[] | false> {
  const killer = new Killer(at);
  const engine = home.start({
    run: killer.run,
    docker: killer.docker(home.docker),
    atPoint: (name) => killer.moment(name),
  });
  home.docker.whileStopping = () => killer.moment("while stopping");
  const ended = await Promise.race([
    work(engine).catch(() => {}),
    killer.killed.promise,
  ]);
  home.docker.whileStopping = async () => {};
  return ended === "killed" && killer.moments;
}

/** The app is whole, whichever version it is: nothing is mixed, and nothing is left over. */
function versionNow(): string {
  const paths = home.layout.app("wiki");
  const state = home.state("wiki");
  // What Docker was told to stop before the kill ends in any case.
  if (home.docker.stopping.has("wiki")) {
    home.docker.change("wiki", { state: "exited" });
  }
  expect(state.change).toBeUndefined();
  for (const place of ["apps", "deployed", "secrets"]) {
    const names = allIn(join(home.root, place));
    expect(names.filter((name) => /\.(next|before)/.test(name))).toEqual([]);
  }
  // A snapshot stays for weeks, so it has the secrets only as Git has them.
  const saved = allIn(paths.snapshots).filter((one) => one.includes("secrets"));
  expect(saved.filter((one) => !one.includes("/folder/"))).toEqual([]);
  const { running } = home.docker;
  const hasOther = allIn(paths.data).includes("from-backup");
  if (!state.deployed && hasOther) {
    expect(home.data("wiki")).toBe("0\n");
    expect(allIn(home.layout.removed)).toEqual([]);
    expect(running.has("wiki")).toBe(false);
    return "none with its data";
  }
  if (!state.deployed) {
    for (const path of [paths.folder, paths.secrets, paths.data]) {
      expect(allIn(path)).toEqual([]);
    }
    expect(read(paths.traefik)).toBeUndefined();
    expect(running.has("wiki")).toBe(false);
    return "none";
  }
  const { image } = state.deployed.services[0];
  const tag: string = image.replace("wiki:", "").replace(".0", "");
  expect(read(join(paths.folder, "wiki.conf"))).toBe(`version = ${tag}\n`);
  expect(read(join(paths.secrets, "key.pem"))).toBe(`key of ${tag}`);
  expect(read(paths.traefik)).toEndWith(`# ${tag}\n`);
  if (state.stopped) {
    expect(running.has("wiki")).toBe(false);
    return `${tag}, stopped`;
  }
  expect(running.get("wiki")).toMatchObject([{ image, state: "running" }]);
  expect(home.data("wiki")).toEndWith(`${tag}\n`);
  return hasOther ? `${tag} with other data` : tag;
}

/** Data from a backup, as a program of that version has left it. */
function otherData(tag: string, folder = join(home.root, "from-backup")) {
  mkdirSync(join(folder, "db"), { recursive: true });
  writeFileSync(join(folder, "db", "written-by"), `${tag}\n`);
  writeFileSync(join(folder, "from-backup"), "");
  return folder;
}

type Case = {
  name: string;
  before?: (engine: AppEngine, first: string) => Promise<unknown>;
  tag?: string;
  work: (engine: AppEngine, commit: string) => Promise<unknown>;
  /** What can be there afterwards. */
  after: string[];
};

const update: Case["work"] = (engine, commit) => engine.deploy("wiki", commit);
const install: Case["before"] = (engine, first) => engine.deploy("wiki", first);

const cases: Case[] = [
  {
    name: "the first installation",
    work: update,
    after: ["none", "2"],
  },
  {
    name: "a first installation that doesn't work",
    tag: "2-crashes",
    work: update,
    after: ["none"],
  },
  { name: "an update", before: install, work: update, after: ["1", "2"] },
  {
    name: "an update that doesn't work",
    before: install,
    tag: "2-crashes",
    work: update,
    after: ["1"],
  },
  {
    name: "the update of a stopped app",
    before: async (engine, first) => {
      await engine.deploy("wiki", first);
      await engine.stop("wiki");
    },
    work: update,
    after: ["1, stopped", "2, stopped"],
  },
  {
    name: "an undo",
    before: async (engine, first) => {
      await engine.deploy("wiki", first);
      const commit = home.repo.git("rev-parse", "HEAD");
      await engine.deploy("wiki", commit);
    },
    work: async (engine) => {
      const [app] = await engine.list();
      await engine.undo("wiki", app!.snapshots[0]!.id);
    },
    after: ["1", "2"],
  },
  {
    name: "a restore of other data",
    before: install,
    work: (engine) => engine.restoreData("wiki", { data: otherData("1") }),
    after: ["1", "1 with other data"],
  },
  {
    name: "a restore of other data with another version",
    before: install,
    work: (engine, commit) =>
      engine.restoreData("wiki", { data: otherData("2"), commit }),
    after: ["1", "2 with other data"],
  },
  {
    name: "a restore of data that doesn't work",
    before: install,
    work: (engine) => engine.restoreData("wiki", { data: otherData("9") }),
    after: ["1"],
  },
  {
    name: "a restore of an app that isn't there",
    before: async () => void otherData("0", home.layout.app("wiki").data),
    work: (engine, commit) =>
      engine.restoreData("wiki", { data: otherData("1"), commit }),
    after: ["none with its data", "2 with other data"],
  },
  {
    name: "a restart",
    before: install,
    work: (engine) => engine.restart("wiki"),
    after: ["1"],
  },
  {
    name: "a stop",
    before: install,
    work: (engine) => engine.stop("wiki"),
    after: ["1, stopped"],
  },
  {
    name: "a removal",
    before: install,
    work: (engine) => engine.remove("wiki", { keepData: true }),
    after: ["none"],
  },
];

test.each(cases)(
  "a kill at any moment of $name",
  async ({ before, tag = "2", work, after }) => {
    const first = home.repo.save("wiki", wiki("1"));
    const second = home.repo.save("wiki", wiki(tag));
    await before?.(home.engine, first);
    const saved = new SavedMachine();
    const seen = new Set<string>();
    for (let at = 1; ; at++) {
      saved.restore();
      const moments = await dieAt(at, (engine) => work(engine, second));
      if (!moments) break;
      const where = `killed at ${at}: ${moments.at(-1)}`;
      await home.start().recover();
      const now = versionNow();
      // What was taken over is either in use or gone.
      if (moments.includes("begun")) {
        expect(allIn(join(home.root, "from-backup")), where).toEqual([]);
      }
      expect(after, where).toContain(now);
      seen.add(now);

      // It also works from here on, whatever happened.
      if (at % 7 === 0 && !now.startsWith("none")) {
        await home.engine.restart("wiki");
      }
    }
    expect([...seen].sort()).toEqual([...after].sort());
  },
  120_000,
);

test("a kill while an earlier kill is being repaired", async () => {
  const first = home.repo.save("wiki", wiki("1"));
  const second = home.repo.save("wiki", wiki("2-crashes"));
  await home.engine.deploy("wiki", first);
  const saved = new SavedMachine();
  // Once after the new version has changed the data, and once in the middle of going back.
  for (const place of ["up", "back: stopped", "back: written down"]) {
    let last: string | undefined;
    for (let at = 1; last !== place; at++) {
      saved.restore();
      const moments = await dieAt(at, (engine) =>
        engine.deploy("wiki", second),
      );
      if (!moments) throw new Error(`There is no ${place}`);
      last = moments.at(-1);
    }
    const damaged = new Map(home.docker.running);
    copyAll(home.root, join(home.folder, "damaged"));
    for (let at = 1; ; at++) {
      rmSync(home.root, { recursive: true });
      copyAll(join(home.folder, "damaged"), home.root);
      home.docker.running = structuredClone(damaged);
      const moments = await dieAt(at, (engine) => engine.recover());
      await home.start().recover();
      const where = `${place}, then ${moments && moments.at(-1)}`;
      expect(versionNow(), where).toBe("1");
      expect(home.data("wiki"), where).toBe("1\n");
      if (!moments) break;
    }
    rmSync(join(home.folder, "damaged"), { recursive: true });
  }
}, 120_000);

test("a kill at any moment while only automations change", async () => {
  const first = home.repo.save("wiki", wiki("1"));
  const compose = wiki("1")["compose.yaml"]!;
  const second = home.repo.save("wiki", {
    "app.toml": `${settings().split("[[job]]")[0]}[[job]]
name = "Scan"
service = "web"
command = "true"
`,
    "compose.yaml": compose.replace(/ {2}clean:\n( {4}.*\n)+/, ""),
  });
  await home.engine.deploy("wiki", first);
  const [running] = home.docker.running.get("wiki")!;
  const saved = new SavedMachine();
  for (let at = 1; ; at++) {
    saved.restore();
    const moments = await dieAt(at, (engine) => engine.deploy("wiki", second));
    const where = `killed at ${at}: ${moments && moments.at(-1)}`;
    await home.start().recover();
    expect(versionNow(), where).toBe("1");
    // The next try finds whatever the first one has left.
    await home.engine.deploy("wiki", second);
    await home.engine.runJob("wiki", "run.scan");
    expect(versionNow(), where).toBe("1");
    expect(home.docker.running.get("wiki"), where).toEqual([running!]);
    if (!moments) break;
  }
}, 120_000);
