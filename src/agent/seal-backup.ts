import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { backupSecretsFile, rcloneFile } from "../config/backup.ts";
import { ConfigRepo } from "./apps/config-repo.ts";
import { layoutOf } from "./apps/layout.ts";
import { readRemote } from "./backups/secrets.ts";
import { BackupProblem } from "./backups/types.ts";
import { recipientsOf, type SealOptions } from "./seal-secrets.ts";

/** The new texts of the two encrypted files for backups, as far as they change. */
export type SealedBackup = {
  secrets?: string;
  rclone?: string;
  /** What the new service is called in the config of rclone. */
  remote?: string;
};

/**
 * Encrypts a new password for the backups, and how rclone signs in to a service. Nothing on this machine or
 * in Git changes. The values are in no command, because everybody on the machine can read those.
 */
export async function sealBackup(
  options: SealOptions,
  { password, rclone }: { password?: string; rclone?: string },
): Promise<SealedBackup> {
  const { run, root, machine, keyFile, publicKey, temporary } = options;
  const repo = new ConfigRepo({ run, folder: layoutOf(root).repo, url: "" });
  const commit = await repo.head();
  if (!commit) {
    throw new BackupProblem("This machine hasn't read the config repo yet.");
  }
  const inGit = (name: string) => repo.text(commit, `${machine}/${name}`);
  if (password && (await inGit(backupSecretsFile)) !== undefined) {
    throw new BackupProblem(
      "Git has a file with a password for the backups of this machine already. Reload the page.",
    );
  }

  await mkdir(temporary, { recursive: true, mode: 0o700 });
  // `mkdtemp` makes a folder that only root can open.
  const folder = await mkdtemp(join(temporary, "seal-"));
  const file = join(folder, "text");
  async function sops(verb: "encrypt" | "decrypt", ...more: string[]) {
    const { code } = await run(["sops", verb, ...more, "--in-place", file], {
      environment: { SOPS_AGE_KEY_FILE: keyFile },
    });
    // What SOPS says could have a part of the file in it.
    if (code !== 0) {
      throw new BackupProblem(
        verb === "decrypt"
          ? `This machine can't open ${rcloneFile}. Encrypt it for the key of this machine first.`
          : "SOPS couldn't encrypt this. The machine may be out of space.",
      );
    }
  }
  async function encrypt(text: string, name: string, type: string) {
    const path = `${machine}/${name}`;
    const to = await recipientsOf(repo, commit!, path, publicKey);
    await writeFile(file, text, { mode: 0o600 });
    const types = ["--input-type", type, "--output-type", type];
    await sops("encrypt", ...types, "--age", to.join(","));
    return await readFile(file, "utf8");
  }
  async function readRclone(): Promise<string> {
    const before = await inGit(rcloneFile);
    if (before === undefined) return "";
    await writeFile(file, before, { mode: 0o600 });
    await sops("decrypt", "--input-type", "binary", "--output-type", "binary");
    return await readFile(file, "utf8");
  }

  async function sealRemote(config: string): Promise<SealedBackup> {
    const { text, remote } = withRemote(await readRclone(), config);
    const sealed = await encrypt(text, rcloneFile, "binary");
    return { rclone: sealed, remote };
  }

  try {
    return {
      ...(password && {
        secrets: await encrypt(
          `BACKUP_PASSWORD=${password}\n`,
          ...([backupSecretsFile, "dotenv"] as const),
        ),
      }),
      ...(rclone && (await sealRemote(rclone))),
    };
  } finally {
    if (existsSync(folder)) await rm(folder, { recursive: true, force: true });
  }
}

/**
 * Adds a service to a config of rclone. The one that is pasted is usually called "drive", whoever signed in,
 * so it gets another name when there is one with its name already. Nobody's sign-in is ever replaced.
 */
function withRemote(
  before: string,
  config: string,
): { text: string; remote: string } {
  const [, given = ""] = /^\s*\[(.+)\]\s*$/m.exec(config) ?? [];
  const { text } = readRemote(config, given);
  const others = before
    .split(/^(?=\s*\[.+\]\s*$)/m)
    .map((part) => part.trim())
    .filter(Boolean);
  const called = (name: string) =>
    text.trim().replace(/^\[.*\]/, () => `[${name}]`);
  let remote = given;
  for (let number = 2; ; number++) {
    const other = others.find((part) => part.startsWith(`[${remote}]`));
    // After an attempt that didn't get to its end, the same one is there already.
    if (other === called(remote)) return { text: before, remote };
    if (!other) break;
    remote = `${given}-${number}`;
  }
  return { text: `${[...others, called(remote)].join("\n\n")}\n`, remote };
}
