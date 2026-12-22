import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { chmod, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const script = resolve(import.meta.dir, "../../setup.sh");
const commit = "c".repeat(40);

let place: string;
let folder: string;
beforeEach(async () => {
  place = mkdtempSync(join(tmpdir(), "snakeden-start-"));
  folder = join(place, "etc");
  await mkdir(join(place, "bin"));
  await program("id", "echo 0");
  await program("uname", "echo x86_64");
  await program(
    "df",
    'echo Filesystem; echo "disk 1 1 ${FREE:-99999999} 1% /"',
  );
  await program("curl", `echo ${commit}`);
  await program(
    "docker",
    `case "$1" in
  info) echo /var/lib/docker ;;
  context) echo unix:///var/run/docker.sock ;;
  image) exit 1 ;;
  pull) [ -z "$PULL_ERROR" ] || { echo "$PULL_ERROR" >&2; exit 1; } ;;
  run) printf '%s\\n' "$@" >${place}/arguments; env >${place}/environment; exit "\${RUN_CODE:-0}" ;;
esac`,
  );
});
afterEach(() => rmSync(place, { recursive: true }));

async function program(name: string, body: string) {
  const path = join(place, "bin", name);
  await Bun.write(path, `#!/bin/sh\n${body}\n`);
  await chmod(path, 0o755);
}

async function start(
  words: string[],
  environment: Record<string, string> = {},
) {
  const child = Bun.spawn(["/bin/sh", script, ...words], {
    cwd: place,
    env: {
      PATH: `${join(place, "bin")}:/usr/sbin:/usr/bin:/sbin:/bin`,
      SNAKEDEN_FOLDER: folder,
      ...environment,
    },
    stdout: "pipe",
    stderr: "pipe",
    // Without a terminal, also when a person runs the tests.
    detached: true,
  });
  const [out, error, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, text: out + error };
}
const argumentsOfDocker = async () =>
  (await Bun.file(join(place, "arguments")).text()).trim().split("\n");

test("a secret never appears among the arguments, which every user can read", async () => {
  await Bun.write(join(place, "my, answers"), "SNAKEDEN_MODE=new\n");
  const { code } = await start(["--yes", "--answers", "my, answers"], {
    SNAKEDEN_REPO_TOKEN: "very secret",
    SNAKEDEN_MACHINE: "Cloud server",
  });
  expect(code).toBe(0);
  const words = await argumentsOfDocker();
  expect(words.join(" ")).not.toContain("very secret");
  expect(words).toContain("SNAKEDEN_REPO_TOKEN");
  expect(words).toContain(`${folder}:${folder}`);
  expect(words).toContain(
    `type=bind,"source=${place}/my, answers",target=/answers.env,readonly`,
  );
  expect(words).not.toContain("-it");
  expect(words.slice(words.indexOf("--yes") - 1)).toEqual([
    `ghcr.io/juandelpueblo/snakeden:${commit}-setup`,
    "--yes",
    "--answers",
    "/answers.env",
  ]);
  const seen = await Bun.file(join(place, "environment")).text();
  expect(seen).toContain("SNAKEDEN_REPO_TOKEN=very secret\n");
  expect(seen).toContain(`SNAKEDEN_VERSION=${commit}\n`);
});

test("only a run that worked decides the version of the next one", async () => {
  const version = join(folder, "version");
  expect((await start(["--yes"], { RUN_CODE: "1" })).code).toBe(1);
  expect((await start(["--plan"])).code).toBe(0);
  expect(existsSync(folder)).toBe(false);

  await start(["--yes"], { SNAKEDEN_VERSION: "older" });
  expect(await Bun.file(version).text()).toBe("older\n");
  await start(["update", "komodo"]);
  const words = await argumentsOfDocker();
  expect(words.slice(-3)).toEqual([
    "ghcr.io/juandelpueblo/snakeden:older-setup",
    "update",
    "komodo",
  ]);
});

test("every problem of the machine is told at once, and nothing starts", async () => {
  await program("id", "echo 1000");
  await program("uname", "echo aarch64");
  const { code, text } = await start(["--answers", "missing"], {
    FREE: "2097152",
  });
  expect(code).toBe(1);
  expect(text).toContain("needs root");
  expect(text).toContain("aarch64");
  expect(text).toContain("Only 2 GB are free");
  expect(text).toContain(`${place}/missing can't be read`);
  expect(existsSync(join(place, "arguments"))).toBe(false);
  expect(existsSync(folder)).toBe(false);
});

test("a version without an image and a missing connection are told apart", async () => {
  const without = await start([], { PULL_ERROR: "manifest unknown" });
  expect(without.code).toBe(1);
  expect(without.text).toContain(`no image for the version ${commit} yet`);
  const offline = await start([], { PULL_ERROR: "dial tcp: i/o timeout" });
  expect(offline.text).toContain("Check the internet connection");
});

test("--only-docker stops when Docker is there", async () => {
  expect((await start(["--only-docker"])).code).toBe(0);
  expect(existsSync(join(place, "arguments"))).toBe(false);
});

test("a plan never installs Docker, whatever the answers allow", async () => {
  // Without the folders of the machine, because Docker may be in them.
  for (const name of ["awk", "tr", "cut", "dirname", "grep", "head", "cat"]) {
    await program(name, `exec ${Bun.which(name)} "$@"`);
  }
  await program(
    "sed",
    `case "$*" in
  *VERSION_ID*) echo 12 ;;
  *ID=*) echo debian ;;
  *) exec ${Bun.which("sed")} "$@" ;;
esac`,
  );
  await program("apt-get", `echo "$@" >>${place}/installed; exit 1`);
  await rm(join(place, "bin/docker"));
  const environment = {
    PATH: join(place, "bin"),
    SNAKEDEN_INSTALL_DOCKER: "yes",
  };

  const planned = await start(["--plan", "--yes"], environment);
  expect(planned.code).toBe(1);
  expect(planned.text).toContain("Docker is missing");
  expect(planned.text).toContain("--only-docker");
  expect(existsSync(join(place, "installed"))).toBe(false);

  await start(["--only-docker"], environment);
  expect(existsSync(join(place, "installed"))).toBe(true);
});
