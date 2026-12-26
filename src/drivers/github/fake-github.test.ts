import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeGithub, token } from "./fake-github.ts";
import { isBeyondRights } from "./fake-repository.ts";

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

test("a request that needs more rights than the den has is refused", async () => {
  const github = await fakeGithub("home/apps", { "README.md": "Apps\n" });
  const ask = async (path: string) => {
    const headers = { authorization: `Bearer ${token}` };
    const url = `${github.api}/repos/home/apps${path}`;
    return (await fetch(url, { headers })).status;
  };
  for (const path of ["/pulls", "/actions/runs", "/commits/main/status"]) {
    expect(isBeyondRights(path)).toBeTrue();
    expect(await ask(`${path}?per_page=1`)).toBe(403);
  }
  expect(await ask("/commits")).toBe(200);
  expect(await ask("/contents/README.md")).toBe(200);
  await github.stop();
});
