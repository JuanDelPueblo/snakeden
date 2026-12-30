import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  chmodSync,
  chownSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = readFileSync(join(import.meta.dir, "install.sh"), "utf8");
let folder: string;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "agent-install-"));
});
afterEach(() => rmSync(folder, { recursive: true }));

/** Runs one part of the script, with another folder in the place of its own. */
function runPart(part: string, data: string, path = process.env.PATH) {
  const parts = script
    .replaceAll("/var/lib/snakeden", data)
    .replace(/^main "\$@"$/m, part);
  return Bun.spawn(["sh", "-c", parts], {
    env: { PATH: path },
    stdout: "ignore",
    stderr: "pipe",
  });
}

test("the program never goes into a folder of another user", async () => {
  // Only root can give a folder away, and for everybody else their own is already one of another user.
  if (process.getuid?.() === 0) chownSync(folder, 1000, 1000);
  const refused = runPart("check_owner", folder);
  expect(await refused.exited).toBe(1);
  expect(await new Response(refused.stderr).text()).toContain(
    "belongs to another user",
  );
  expect(await runPart("check_owner", "/usr").exited).toBe(0);
  expect(await runPart("check_owner", join(folder, "new")).exited).toBe(0);
});

test("an interrupted download leaves nothing behind", async () => {
  const tools = join(folder, "tools");
  const started = join(folder, "started");
  mkdirSync(tools);
  writeFileSync(
    join(tools, "curl"),
    `#!/bin/sh\necho half\ntouch ${started}\nsleep 0.5\n`,
  );
  chmodSync(join(tools, "curl"), 0o755);
  const data = join(folder, "data");
  const child = runPart(
    "address=https://den.example.com processor=x64; install_program",
    data,
    `${tools}:${process.env.PATH}`,
  );
  while (!(await Bun.file(started).exists())) await Bun.sleep(5);
  expect(readdirSync(join(data, "bin"))).toHaveLength(2);
  child.kill("SIGINT");
  expect(await child.exited).toBe(1);
  expect(readdirSync(join(data, "bin"))).toEqual([]);
});

test("a program that fits already isn't downloaded again", async () => {
  const shipped = join(folder, "shipped");
  writeFileSync(shipped, "#!/bin/sh\necho snakeden 7 x64\n");
  chmodSync(shipped, 0o755);
  const data = join(folder, "data");
  // The address leads to nothing, so a download would fail.
  const install = (version: number) =>
    runPart(
      `address=http://127.0.0.1:9 processor=x64 wanted='snakeden ${version}' shipped=${shipped}; install_program`,
      data,
    ).exited;
  expect(await install(8)).toBe(1);
  expect(readdirSync(join(data, "bin"))).toEqual([]);
  expect(await install(7)).toBe(0);
  expect(readdirSync(join(data, "bin"))).toEqual(["snakeden"]);
  rmSync(shipped);
  expect(await install(7)).toBe(0);
});

test("another system is refused in one sentence", async () => {
  const run = Bun.spawn(
    ["sh", join(import.meta.dir, "install.sh"), "https://den.example.com", "k"],
    { stdout: "pipe", stderr: "pipe" },
  );
  expect(await run.exited).toBe(1);
  expect(await new Response(run.stdout).text()).toBe("");
  expect(await new Response(run.stderr).text()).toBe(
    "SnakeDen can't run on this system. Use Debian 13, TrueNAS with the custom app, or SnakeDen's own system.\n",
  );
});
