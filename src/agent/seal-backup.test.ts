import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AgeKey, keyFileIn, newAgeKey, saveAgeKey } from "./age-key.ts";
import { ConfigRepo } from "./apps/config-repo.ts";
import { layoutOf } from "./apps/layout.ts";
import { TestRepo } from "./apps/test-machine.ts";
import { backupLayoutOf } from "./backups/layout.ts";
import { readSecrets } from "./backups/secrets.ts";
import { run, type Run } from "./run.ts";
import { sealBackup } from "./seal-backup.ts";

const password = "abcd-efgh-jkmn-pqrs-tuvw-xyz2-3456";
const drive = (token: string) =>
  `[drive]\ntype = drive\nscope = drive.file\ntoken = {"refresh_token":"${token}"}\n`;

let folder: string;
let repo: TestRepo;
let key: AgeKey;
let commands: string[][];
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "seal-"));
  repo = new TestRepo(join(folder, "config"));
  key = newAgeKey();
  saveAgeKey(folder, key);
  commands = [];
});
afterEach(() => rmSync(folder, { recursive: true }));

const watched: Run = (command, options) => {
  commands.push(command);
  return run(command, options);
};
const temporary = () => join(folder, "temporary");
async function seal(secrets: Parameters<typeof sealBackup>[1]) {
  await new ConfigRepo({
    ...{ run, folder: layoutOf(folder).repo, url: repo.folder },
  }).fetch();
  return await sealBackup(
    {
      ...{ run: watched, root: folder, machine: "home" },
      ...{ keyFile: keyFileIn(folder), publicKey: key.publicKey },
      temporary: temporary(),
    },
    secrets,
  );
}
const testWithSops = test.skipIf(!Bun.which("sops"));

testWithSops(
  "the machine can read what it has encrypted, and nobody else",
  async () => {
    const first = await seal({ password, rclone: drive("first-token") });
    expect(first.secrets).toMatch(/^BACKUP_PASSWORD=ENC\[/);
    expect(JSON.stringify(first)).not.toMatch(/first-token|abcd-efgh/);
    expect(commands.flat().join(" ")).not.toMatch(/first-token|abcd-efgh/);
    expect(readdirSync(temporary())).toEqual([]);

    const read = (files: typeof first) =>
      readSecrets(files, {
        ...{ run, keyFile: keyFileIn(folder), layout: backupLayoutOf(folder) },
      });
    expect(await read(first)).toMatchObject({
      ...{ password, rclone: drive("first-token") },
    });

    repo.write("home/backup.env", first.secrets);
    repo.write("home/backup/rclone.conf", first.rclone);
    repo.commit();
    await expect(seal({ password })).rejects.toThrow("already");
    const box = "[other]\ntype = webdav\nurl = https://files.example.com\n";
    const second = await seal({ rclone: box });
    expect(second.secrets).toBeUndefined();
    const both = await read({ ...first, ...second });
    expect(both.rclone).toBe(`${drive("first-token")}\n${box}`);

    // Somebody else's account is called the same, and must not take the place of the first.
    repo.write("home/backup/rclone.conf", second.rclone);
    repo.commit();
    const third = await seal({ rclone: drive("other-token") });
    expect(third.remote).toBe("drive-2");
    const second2 = drive("other-token").replace("[drive]", "[drive-2]");
    expect((await read({ ...first, ...third })).rclone).toBe(
      `${both.rclone}\n${second2}`,
    );
    // An attempt that broke off left it there, and trying again adds nothing.
    repo.write("home/backup/rclone.conf", third.rclone);
    repo.commit();
    const again = await seal({ rclone: drive("other-token") });
    expect(again.remote).toBe("drive-2");
    expect((await read({ ...first, ...again })).rclone).toBe(
      `${both.rclone}\n${second2}`,
    );
  },
  20_000,
);

testWithSops("a service that could do harm is refused", async () => {
  await expect(seal({ rclone: "[x]\ntype = local\n" })).rejects.toThrow(
    "can't be used here",
  );
  await expect(
    seal({ rclone: `${drive("t")}password_command = rm\n` }),
  ).rejects.toThrow("password_command");
  expect(readdirSync(temporary())).toEqual([]);
});
