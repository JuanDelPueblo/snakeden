import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AgeKey, keyFileIn, newAgeKey, saveAgeKey } from "./age-key.ts";
import { ConfigRepo } from "./apps/config-repo.ts";
import { layoutOf } from "./apps/layout.ts";
import { TestRepo } from "./apps/test-machine.ts";
import { readMachineFiles } from "./machine-files.ts";
import { run } from "./run.ts";

let folder: string;
let repo: TestRepo;
let key: AgeKey;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "files-"));
  repo = new TestRepo(join(folder, "config"));
  key = newAgeKey();
  saveAgeKey(folder, key);
});
afterEach(() => rmSync(folder, { recursive: true }));

const fetch = () =>
  new ConfigRepo({
    ...{ run, folder: layoutOf(folder).repo, url: repo.folder },
  }).fetch();
const temporary = () => join(folder, "temporary");
const read = () =>
  readMachineFiles({
    ...{ run, root: folder, machine: "home", temporary: temporary() },
    keyFile: keyFileIn(folder),
  });

async function encrypt(text: string, { publicKey }: AgeKey): Promise<string> {
  const file = join(folder, "plain.env");
  writeFileSync(file, text);
  const types = ["--input-type", "dotenv", "--output-type", "dotenv"];
  const command = ["sops", "encrypt", ...types, "--age", publicKey, file];
  return (await run(command)).out;
}

const testWithSops = test.skipIf(!Bun.which("sops"));

testWithSops("the copy of the config repo is enough", async () => {
  await expect(read()).rejects.toThrow("hasn't read the config repo yet");
  repo.write("home/machine.toml", undefined);
  repo.commit();
  await fetch();
  await expect(read()).rejects.toThrow("Git has no home/machine.toml");

  const toml = 'pools = ["tank"]\n';
  const secrets = await encrypt("SHARE_PASSWORD_SAM=a b\n", key);
  repo.write("home/machine.toml", toml);
  repo.write("home/secrets.env", secrets);
  repo.commit();
  await fetch();
  rmSync(repo.folder, { recursive: true });
  expect(await read()).toEqual({
    ...{ toml, secrets: { SHARE_PASSWORD_SAM: "a b" } },
  });
  expect(readdirSync(temporary())).toEqual([]);
});

testWithSops(
  "without its secrets, the rest of the machine is still known",
  async () => {
    repo.write("home/secrets.env", await encrypt("A=b\n", newAgeKey()));
    repo.commit();
    await fetch();
    expect(await read()).toEqual({
      ...{ toml: "", secrets: {} },
      problem:
        "This machine can't decrypt the secrets.env of this machine. Encrypt it for the key of this machine.",
    });
  },
);
