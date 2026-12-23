import type { App } from "./app.ts";
import {
  type Backup,
  backupFolder,
  backupSecretsFile,
  backupSecretsOf,
  rcloneFile,
} from "./backup.ts";
import { checkRecipients } from "./check-app.ts";
import type { Files } from "./files.ts";
import type { reportTo } from "./problem.ts";
import { readEncryptedFile, readEncryptedValues } from "./sops.ts";

/** The files of a machine that its backups need, and the apps that they name. */
export function checkBackupFiles(
  files: Files,
  {
    id,
    machine: { backup },
    apps,
  }: { id: string; machine: { backup?: Backup }; apps: App[] },
  keys: (file: string) => string[] | undefined,
  secretsCanWait: boolean,
  reportIn: (file: string) => ReturnType<typeof reportTo>,
) {
  const level = secretsCanWait ? "warning" : "error";
  const targets = backup?.targets ?? [];

  const secretsPath = `${id}/${backupSecretsFile}`;
  const secretsText = files.get(secretsPath);
  const reportSecrets = reportIn(secretsPath);
  const wanted = backupSecretsOf({ targets });
  if (secretsText !== undefined) {
    const secrets = readEncryptedValues(secretsText);
    if (!secrets || secrets.plain.length > 0) {
      reportSecrets(
        `This file isn't encrypted. Change what is in it, and encrypt it with: sops encrypt --in-place ${secretsPath}`,
      );
    } else {
      checkRecipients(secrets, keys(secretsPath), secretsPath, reportSecrets);
      for (const { name, about } of wanted) {
        if (secrets.names.includes(name) && !secrets.empty.includes(name))
          continue;
        reportSecrets(
          `${name} is missing, ${about}. Add it with: sops ${secretsPath}`,
        );
      }
    }
  } else if (wanted.length > 0) {
    const list = wanted.map(({ name, about }) => `${name} (${about})`);
    reportSecrets(
      `This file is missing. The backups need these in it: ${list.join(", ")}. Encrypt it with: sops encrypt --in-place ${secretsPath}`,
      { level },
    );
  }

  const rclonePath = `${id}/${rcloneFile}`;
  const rcloneText = files.get(rclonePath);
  const reportRclone = reportIn(rclonePath);
  if (rcloneText !== undefined) {
    const encrypted = readEncryptedFile(rcloneText);
    if (typeof encrypted !== "object" || encrypted.plain.length > 0) {
      reportRclone(
        `This file isn't encrypted as a whole. Sign in with rclone again, and encrypt the new file with: sops encrypt --input-type binary --output-type binary --in-place ${rclonePath}`,
      );
    } else {
      checkRecipients(encrypted, keys(rclonePath), rclonePath, reportRclone);
    }
  } else if (targets.some(({ kind }) => kind === "rclone")) {
    reportRclone(
      "This file is missing. A backup target uses rclone, which has its sign-in there.",
      { level },
    );
  }

  const report = reportIn(`${id}/machine.toml`);
  for (const { name, apps: names = [] } of targets) {
    for (const app of names) {
      if (apps.some((one) => one.id === app)) continue;
      report(
        `The backup target "${name}" names the app ${app}, but there is no such app. Remove it.`,
      );
    }
  }
  if (apps.some((app) => app.id === backupFolder)) {
    reportIn(`${id}/${backupFolder}`)(
      `An app can't have the name ${backupFolder}, because this folder is for the settings of backups. Rename it.`,
    );
  }
}
