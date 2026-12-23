import { afterAll, beforeAll, describe, expect, test } from "bun:test";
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
import { connectDocker } from "./docker.ts";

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
const build = (docker: ReturnType<typeof connect>, context: string) =>
  docker.build({
    ...{ image, context, dockerfile: join(context, "Dockerfile") },
    ...{ labels: {}, secrets: {}, onLine() {}, timeoutMs: 10 * 60_000 },
    auths: { "ghcr.io": { auth: "c2FtOnBhc3M=" } },
    signal: new AbortController().signal,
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

describe.skipIf(process.env.DOCKER_TEST !== "1")("with a real Docker", () => {
  const ask = (...command: string[]) =>
    Bun.spawnSync(["docker", ...command], {
      env: { ...process.env, DOCKER_HOST: `unix://${socket}` },
    })
      .stdout.toString()
      .trim();
  afterAll(() => {
    ask("image", "rm", "--force", image);
  });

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
    const from = ask("create", "busybox:1.37.0-musl");
    const busybox = join(folder, "busybox");
    ask("cp", `${from}:/bin/busybox`, busybox);
    ask("rm", from);
    const step = (command: string) =>
      `RUN --mount=type=cache,target=/cache ["/busybox", "sh", "-c", "${command}"]\n`;
    const make = (name: string, ...steps: string[]) => {
      const place = project(name, {
        Dockerfile: `FROM scratch\nCOPY busybox /\n${steps.join("")}`,
      });
      copyFileSync(busybox, join(place, "busybox"));
      chmodSync(join(place, "busybox"), 0o755);
      return place;
    };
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
