import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { goodRepo } from "./test-repo.ts";

const folders: string[] = [];
afterEach(async () => {
  for (const folder of folders.splice(0)) await rm(folder, { recursive: true });
});

async function run(files: Map<string, string>, ...options: string[]) {
  const folder = await mkdtemp(join(tmpdir(), "snakeden-config-"));
  folders.push(folder);
  for (const [path, text] of files) await Bun.write(join(folder, path), text);
  await symlink("/etc", join(folder, "etc"));
  const program = Bun.spawn(
    [process.execPath, `${import.meta.dir}/check.ts`, folder, ...options],
    {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, GITHUB_ACTIONS: "" },
    },
  );
  const [output, code] = await Promise.all([
    new Response(program.stdout).text(),
    program.exited,
  ]);
  return { output, code };
}

test("a good repo ends without an error", async () => {
  expect(await run(goodRepo())).toEqual({
    output: "Everything is fine.\n",
    code: 0,
  });
});

test("problems are printed, and errors end with 1", async () => {
  const files = goodRepo();
  files.set("home/photos/secrets.env.example", "DB_PASSWORD=\n");
  files.delete("home/photos/secrets.env");
  const strict = await run(files);
  expect(strict.code).toBe(1);
  expect(strict.output).toStartWith(
    "home/photos/secrets.env\n  This file is missing.",
  );
  expect(strict.output).toEndWith("\n1 error, 0 warnings.\n");
  const early = await run(files, "--secrets-can-wait");
  expect(early.code).toBe(0);
  expect(early.output).toEndWith("\n0 errors, 1 warning.\n");
});

test("an unknown option checks nothing", async () => {
  expect(await run(goodRepo(), "--fast")).toEqual({ output: "", code: 1 });
});
