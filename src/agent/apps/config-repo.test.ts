import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run, type Run } from "../run.ts";
import { ConfigRepo } from "./config-repo.ts";
import { read, TestRepo } from "./test-machine.ts";

let folder: string;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "config-repo-"));
});
afterEach(() => rmSync(folder, { recursive: true }));

test("the token only goes to the host of the repo, and to nobody who listens", async () => {
  const tokenFile = join(folder, "it's a token");
  writeFileSync(tokenFile, "secret-token");
  let environment: Record<string, string> | undefined;
  const listen: Run = async (_, options) => {
    environment = options?.environment;
    return { code: 0, out: "", error: "" };
  };
  const url = "https://git.example.com/me/config.git";
  const at = { folder: join(folder, "repo.git"), url, tokenFile };
  await new ConfigRepo({ run: listen, ...at }).fetch();
  expect(JSON.stringify(environment)).not.toContain("secret-token");

  const ask = (host: string) =>
    Bun.spawnSync(["git", "credential", "fill"], {
      env: {
        ...process.env,
        ...environment,
        // Keep desktop askpass helpers (for example ksshaskpass) from popping up when no helper matches.
        GIT_ASKPASS: "",
        SSH_ASKPASS: "",
        SSH_ASKPASS_REQUIRE: "never",
      },
      stdin: Buffer.from(`protocol=https\nhost=${host}\n\n`),
    }).stdout.toString();
  expect(ask("git.example.com")).toContain("password=secret-token\n");
  expect(ask("evil.example.com")).not.toContain("secret-token");
});

test("writes each file as it is, whatever the attributes in Git say", async () => {
  const source = new TestRepo(join(folder, "source"));
  source.save("wiki", {
    ".gitattributes": "* text eol=crlf\n*.txt export-ignore\n",
    "deep/a.txt": "one\ntwo\n",
    "run.sh": "#!/bin/sh\n",
  });
  source.git("update-index", "--chmod=+x", "home/wiki/run.sh");
  source.git("commit", "--quiet", "--message", "Make it a program");
  const at = { folder: join(folder, "repo.git"), url: source.folder };
  const repo = new ConfigRepo({ run, ...at });
  await repo.fetch();
  const tree = await repo.folderAt((await repo.head())!, "home/wiki");
  const target = join(folder, "target");
  await repo.export(tree!, target);
  expect(read(join(target, "deep/a.txt"))).toBe("one\ntwo\n");
  expect(statSync(join(target, "deep/a.txt")).mode & 0o777).toBe(0o644);
  expect(statSync(join(target, "deep")).mode & 0o777).toBe(0o755);
  expect(statSync(join(target, "run.sh")).mode & 0o777).toBe(0o755);

  // A power failure can leave this behind.
  writeFileSync(join(at.folder, "HEAD"), "");
  const commit = source.commit();
  await repo.fetch();
  expect(await repo.head()).toBe(commit);
});
