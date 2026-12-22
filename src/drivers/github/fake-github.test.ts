import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeGithub } from "./fake-github.ts";

test("works for someone whose Git signs commits with a key that isn't there", async () => {
  const folder = await mkdtemp(join(tmpdir(), "git-config-"));
  const before = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = join(folder, "config");
  try {
    await Bun.write(
      process.env.GIT_CONFIG_GLOBAL,
      "[commit]\n\tgpgsign = true\n[user]\n\tsigningkey = 0000000000000000\n",
    );
    const github = await fakeGithub("home/apps", { "README.md": "Apps\n" });
    expect(await github.log()).toEqual(["Start"]);
    await github.stop();
  } finally {
    if (before === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = before;
    await rm(folder, { recursive: true });
  }
});
