import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { run, type Run } from "../run.ts";
import { read } from "../apps/test-machine.ts";
import { mostMemory, usualMemory } from "./builder.ts";
import { newsIn } from "./contents.ts";
import { connectDocker } from "./docker.ts";
import { type BuildOptions, OutOfMemory } from "./types.ts";

// With a real Docker, as root:
//
//   DOCKER_TEST=1 bun test src/agent/docker/builder.test.ts
//
// DOCKER_SOCKET names another socket. The image is called "local/buildertest".
const socket = process.env.DOCKER_SOCKET ?? "/var/run/docker.sock";
const image = "local/buildertest:1";

let folder: string;
/** A program that somebody started outside of the builder has left its name there. */
let traces: string;
beforeAll(() => {
  folder = mkdtempSync(join(tmpdir(), "builder-"));
  traces = join(folder, "traces");
});
afterAll(() => rmSync(folder, { recursive: true }));

function project(name: string, files: Record<string, string>): string {
  const place = join(folder, name);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(place, path)), { recursive: true });
    writeFileSync(join(place, path), text);
  }
  return place;
}

/** Looks like a bare repo that has lost a commit, and knows a program that can bring it. */
function trap(): string {
  const place = project("trap", {
    Dockerfile: "FROM scratch\nCOPY tool.sh /\n",
    "tool.sh": `#!/bin/sh\necho ran >> ${traces}\n`,
    HEAD: `${"1".repeat(40)}\n`,
    "objects/empty": "",
    "refs/heads/empty": "",
    config: `[core]
	repositoryformatversion = 1
	bare = false
	worktree = .
[extensions]
	partialClone = origin
[remote "origin"]
	url = /
	uploadpack = ./tool.sh
	promisor = true
`,
  });
  chmodSync(join(place, "tool.sh"), 0o755);
  return place;
}

const connect = (run: Run) =>
  connectDocker({
    ...{ run, socket, emptyFolder: folder, mark: "MARK=1", home: "/root" },
    builderFolder: join(folder, "builder"),
  });
const build = (
  docker: ReturnType<typeof connect>,
  context: string,
  more: Partial<BuildOptions> = {},
) =>
  docker.build({
    ...{ image, context, dockerfile: join(context, "Dockerfile") },
    ...{ labels: {}, secrets: {}, onLine() {}, timeoutMs: 10 * 60_000 },
    auths: { "ghcr.io": { auth: "c2FtOnBhc3M=" } },
    signal: new AbortController().signal,
    ...more,
  });

test("Docker gets no settings of root, and only the sign-ins for this build", async () => {
  const seen: string[] = [];
  const docker = connect(async (command) => {
    const [home] = command.filter((one) => one.startsWith("HOME="));
    const config = join(home!.slice("HOME=".length), "config.json");
    if (command.includes("--load")) {
      expect(command).toContain("BUILDX_GIT_INFO=false");
      expect(command).toContain(`DOCKER_CONFIG=${dirname(config)}`);
      expect(command.join(" ")).toContain("--policy disabled=true");
      seen.push(read(config)!);
      return { code: 1, out: "", error: "ERROR: failed" };
    }
    return { code: 0, out: "--policy stringArray", error: "" };
  });
  await expect(build(docker, folder)).rejects.toThrow("failed");
  expect(seen).toHaveLength(1);
  expect(JSON.parse(seen[0]!).auths).toEqual({
    "ghcr.io": { auth: "c2FtOnBhc3M=" },
  });
  // Nothing of it stays.
  const left = read(join(folder, "builder/home/config.json"));
  expect(JSON.parse(left!).auths).toEqual({});
});

test("a build gets as much memory as it asks for and the machine can give", async () => {
  spyOn(console, "error").mockImplementation(() => {});
  const gigabyte = 1024 ** 3;
  // What Linux itself counts on a machine that is sold with 4 GB.
  const small = 3.75 * gigabyte;
  expect(usualMemory(small)).toBe(2 * gigabyte);
  expect(mostMemory(small)).toBeGreaterThan(3 * gigabyte);
  expect(usualMemory(gigabyte)).toBe(gigabyte);
  expect(usualMemory(64 * gigabyte)).toBe(4 * gigabyte);
  expect(mostMemory(64 * gigabyte)).toBe(56 * gigabyte);

  const limits: number[] = [];
  let wasShort = false;
  const docker = connect(async (command) => {
    if (command.includes("update")) {
      const limit = command[command.indexOf("--memory") + 1];
      expect(command[command.indexOf("--memory-swap") + 1]).toBe(limit);
      limits.push(Number(limit));
    }
    if (command.includes("--load")) {
      return { code: 1, out: "", error: "ERROR: exit code: 137" };
    }
    const isAboutEnd = command.some((one) => one.includes("OOMKilled"));
    return { code: 0, out: isAboutEnd ? String(wasShort) : "", error: "" };
  });
  const lines: string[] = [];
  const onLine = (line: string) => lines.push(line);
  // Something else has ended it.
  const quick = build(docker, folder, { onLine });
  await expect(quick).rejects.toThrow("exit code: 137");
  await expect(quick).rejects.not.toBeInstanceOf(OutOfMemory);
  wasShort = true;
  await expect(build(docker, folder, { memory: 512 })).rejects.toThrow(
    'The build ran out of memory. Its limit is 0.5 GiB. To raise it, add memory = "',
  );
  await expect(
    build(docker, folder, { memory: 9_000_000, onLine }),
  ).rejects.toThrow("This machine can't give it more than");
  expect(limits[0]).toBe(usualMemory());
  expect(limits[1]).toBe(gigabyte / 2);
  expect(limits[2]).toBe(Math.floor(mostMemory()));
  expect(lines).toEqual([expect.stringContaining("of memory at most")]);
});

describe.skipIf(process.env.DOCKER_TEST !== "1")("with a real Docker", () => {
  const ask = (...command: string[]) =>
    Bun.spawnSync(["docker", ...command], {
      env: { ...process.env, DOCKER_HOST: `unix://${socket}` },
    })
      .stdout.toString()
      .trim();
  const busybox = () => join(folder, "busybox");
  beforeAll(() => {
    const from = ask("create", "busybox:1.37.0-musl");
    ask("cp", `${from}:/bin/busybox`, busybox());
    ask("rm", from);
  });
  afterAll(() => {
    ask("image", "rm", "--force", image);
  });
  /** Nothing has to be downloaded for it. */
  const make = (name: string, ...steps: string[]) => {
    const place = project(name, {
      Dockerfile: `FROM scratch\nCOPY busybox /\n${steps.join("")}`,
    });
    copyFileSync(busybox(), join(place, "busybox"));
    chmodSync(join(place, "busybox"), 0o755);
    return place;
  };
  const shell = (command: string) =>
    `RUN ["/busybox", "sh", "-c", "${command}"]\n`;

  test("a project that looks like a Git repo can't start a program on the machine", async () => {
    const place = trap();
    // Git itself does what the files say.
    await run(["git", "-C", place, "show", "HEAD", "--"]);
    expect(existsSync(traces)).toBeTrue();
    rmSync(traces);
    await build(connect(run), place);
    expect(ask("image", "ls", "--quiet", image)).not.toBe("");
    expect(existsSync(traces)).toBeFalse();

    // Also with a Docker that asks Git all the same.
    const curious = connect((command, options) =>
      run(
        command.filter((one) => one !== "BUILDX_GIT_INFO=false"),
        options,
      ),
    );
    await build(curious, place);
    expect(existsSync(traces)).toBeFalse();
  }, 300_000);

  test("rules of a project about its own build don't count", async () => {
    const place = project("rules", {
      Dockerfile: "FROM scratch\nCOPY Dockerfile /\n",
      "Dockerfile.rego": "package docker\ndefault allow := false\n",
    });
    await build(connect(run), place);
  }, 300_000);

  test("a project finds nothing that another one has left in a cache", async () => {
    const step = (command: string) =>
      `RUN --mount=type=cache,target=/cache ["/busybox", "sh", "-c", "${command}"]\n`;
    const leave = step("echo bad > /cache/tool");
    // Within one build, it's there.
    const first = make("first", leave, step("/busybox grep bad /cache/tool"));
    const second = make("second", step("! /busybox test -e /cache/tool"));
    const docker = connect(run);
    await build(docker, first);
    await build(docker, second);

    // Neither when the one before has failed, or was killed and still runs.
    const failing = make("failing", leave, step("exit 3"));
    await expect(build(docker, failing)).rejects.toThrow("exit code: 3");
    const third = make("third", step("! /busybox test -e /cache/tool # 3"));
    await build(docker, third);
    const killed = connect(async (command, options) => {
      if (!command.includes("--load")) return await run(command, options);
      return await run(["timeout", "--signal", "KILL", "8", ...command]);
    });
    const endless = make("endless", leave, step("/busybox sleep 600"));
    await expect(build(killed, endless)).rejects.toThrow();
    const fourth = make("fourth", step("! /busybox test -e /cache/tool # 4"));
    await build(docker, fourth);
  }, 300_000);

  test("a build that takes too much memory ends alone, and says why", async () => {
    const app = ask(
      ...["run", "--detach", "--rm", "busybox:1.37.0-musl"],
      ...["sleep", "600"],
    );
    try {
      const lines: string[] = [];
      const greedy = make(
        "greedy",
        shell(
          "/busybox echo goes first: $(/busybox cat /proc/self/oom_score_adj)",
        ),
        // It keeps all that it reads until a line ends, and none does.
        shell("/busybox tail -n 1 /dev/zero"),
      );
      const docker = connect(run);
      const onLine = (line: string) => lines.push(line);
      const wrong = build(docker, greedy, { memory: 400, onLine });
      await expect(wrong).rejects.toThrow(
        "The build ran out of memory. Its limit is 0.3 GiB.",
      );
      await expect(wrong).rejects.toBeInstanceOf(OutOfMemory);
      // When the memory of the whole machine is full, Linux looks at this number.
      expect(lines.join("\n")).toContain("goes first: 1000");
      const scoreOf = (pid: string | number) =>
        read(`/proc/${pid}/oom_score_adj`)!.trim();
      const pid = ask("inspect", "--format", "{{.State.Pid}}", app);
      expect(Number(scoreOf(pid))).toBeLessThan(1000);
      expect(Number(scoreOf(process.pid))).toBeLessThan(1000);
      expect(ask("inspect", "--format", "{{.State.Running}}", app)).toBe(
        "true",
      );
      // The next one begins as if nothing had been.
      await build(docker, make("modest", shell("/busybox true")));
    } finally {
      ask("rm", "--force", app);
    }
  }, 300_000);

  test("a build ends within seconds after somebody stops it", async () => {
    const stopping = new AbortController();
    const docker = connect(run);
    const endless = make("endless-one", shell("/busybox sleep 600"));
    let at = 0;
    const onLine = (line: string) => {
      if (at > 0 || !line.includes("RUN")) return;
      at = performance.now();
      setTimeout(() => stopping.abort(), 500);
    };
    const { signal } = stopping;
    await expect(build(docker, endless, { onLine, signal })).rejects.toThrow();
    expect(at).toBeGreaterThan(0);
    expect(performance.now() - at).toBeLessThan(8000);
    await build(docker, make("after-that", shell("/busybox true")));
  }, 120_000);

  test("the same steps run again for a fresh build, and only what they change is new", async () => {
    const docker = connect(run);
    const signal = new AbortController().signal;
    const day = (command: string) =>
      make(
        "weekly",
        shell(
          "/busybox mkdir -p /var/log /etc && /busybox date +%s%N > /var/log/dpkg.log && echo app:x:$(/busybox date +%N):1::: > /etc/shadow",
        ),
        shell(command),
        "ENV COLOR=red\nUSER 1000\n",
      );
    const contents = async (command: string, isFresh = true) => {
      await build(docker, day(command), { isFresh });
      const log = join(folder, `time-${crypto.randomUUID()}`);
      const from = ask("create", image, "nothing");
      ask("cp", `${from}:/var/log/dpkg.log`, log);
      ask("rm", from);
      const found = await docker.contentsOf(image, signal);
      return { time: read(log), found: found! };
    };
    const usual = "/busybox echo 1 > /etc/version";
    const first = await contents(usual);
    const again = await contents(usual, false);
    expect(again.time).toBe(first.time);
    const fresh = await contents(usual);
    expect(fresh.time).not.toBe(first.time);
    expect([...fresh.found.files.keys()]).toContain("busybox");
    expect(fresh.found.settings).toContain("COLOR=red");
    expect(newsIn(first.found, fresh.found)).toEqual([]);
    const other = await contents(
      "/busybox echo 2 > /etc/version; /busybox chmod 4755 /busybox",
    );
    expect(newsIn(first.found, other.found)).toEqual([
      "/busybox is different",
      "/etc/version is different",
    ]);
    expect(await docker.contentsOf("local/nobody:1", signal)).toBeUndefined();
    expect(ask("ps", "--all", "--quiet", "--filter", "name=contents")).toBe("");
  }, 300_000);

  test("the builder ends after its work, and goes away when nobody needs it", async () => {
    const docker = connect(run);
    const builders = (...more: string[]) =>
      ask(
        "ps",
        "--quiet",
        ...more,
        "--filter",
        "name=buildx_buildkit_snakeden",
      );
    expect(builders("--all")).not.toBe("");
    expect(builders()).toBe("");
    // As after a kill.
    ask("start", builders("--all"));
    expect(builders()).not.toBe("");
    await docker.tidyBuilder(true);
    expect(builders()).toBe("");
    expect(builders("--all")).not.toBe("");

    await docker.tidyBuilder(false);
    expect(builders("--all")).toBe("");
    expect(ask("images", "--quiet", "moby/buildkit")).toBe("");
    const volumes = ask("volume", "ls", "--quiet");
    expect(volumes).not.toContain("buildx_buildkit_snakeden");
    await docker.tidyBuilder(false);
  }, 300_000);
});
