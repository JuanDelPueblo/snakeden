import { randomInt } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { Run } from "../run.ts";
import { writeSafely } from "../store.ts";
import { type BackupLayout, shortHash } from "./layout.ts";
import { type BackupFiles, BackupProblem } from "./types.ts";

export type BackupSecrets = {
  password: string;
  /** For targets of the kind "rest". */
  rest?: { user: string; password: string };
  /** What is in the rclone.conf from Git. */
  rclone?: string;
};

/** Decrypts what the backups need. It stays in memory, except for the config of rclone. */
export async function readSecrets(
  { secrets, rclone }: BackupFiles,
  { run, keyFile, layout }: { run: Run; keyFile: string; layout: BackupLayout },
): Promise<BackupSecrets> {
  if (secrets === undefined) {
    throw new BackupProblem(
      "The file backup.env is missing. Add it next to machine.toml, with BACKUP_PASSWORD in it.",
    );
  }
  /** SOPS only reads files, and everything here is still encrypted. */
  async function decrypt(name: string, text: string, types: string[]) {
    const file = join(layout.temporary, `encrypted-${crypto.randomUUID()}`);
    mkdirSync(layout.temporary, { recursive: true, mode: 0o700 });
    writeSafely(file, text);
    try {
      const { code, out } = await run(["sops", "decrypt", ...types, file], {
        environment: { SOPS_AGE_KEY_FILE: keyFile },
      });
      if (code === 0) return out;
      throw new BackupProblem(
        `This machine can't decrypt ${name}. Encrypt it for the key of this machine.`,
      );
    } finally {
      await rm(file, { force: true });
    }
  }
  const json = await decrypt("backup.env", secrets, [
    ...["--input-type", "dotenv", "--output-type", "json"],
  ]);
  let values: Record<string, unknown>;
  try {
    values = JSON.parse(json) as Record<string, unknown>;
  } catch {
    // The error could show a part of a password.
    throw new BackupProblem(
      "backup.env can't be read. Write NAME=value lines.",
    );
  }
  const text = (name: string) =>
    typeof values[name] === "string" ? values[name].trim() : "";
  const password = text("BACKUP_PASSWORD");
  if (!password) {
    throw new BackupProblem("backup.env has no value for BACKUP_PASSWORD.");
  }
  const user = text("BACKUP_REST_USER");
  const binary = ["--input-type", "binary", "--output-type", "binary"];
  return {
    password,
    ...(user && { rest: { user, password: text("BACKUP_REST_PASSWORD") } }),
    ...(rclone !== undefined && {
      rclone: await decrypt("backup/rclone.conf", rclone, binary),
    }),
  };
}

/**
 * The config that rclone uses and writes to, because some services give it a new sign-in from time to time
 * and refuse the old one. The file in Git is only where it began, until somebody puts another one there.
 */
export function placeRcloneConfig(text: string, layout: BackupLayout): string {
  const start = shortHash(text);
  const isSameStart =
    existsSync(layout.rclone) &&
    existsSync(layout.rcloneStart) &&
    readFileSync(layout.rcloneStart, "utf8") === start;
  if (!isSameStart) {
    // In this order, a kill in between only means that it's done again.
    writeSafely(layout.rclone, text);
    writeSafely(layout.rcloneStart, start);
  }
  return layout.rclone;
}

/** The settings of one remote, such as `type`. */
export function remoteIn(config: string, name: string): Map<string, string> {
  const values = new Map<string, string>();
  let isHere = false;
  for (const line of config.split(/\r?\n/)) {
    const [, section] = /^\s*\[(.+)\]\s*$/.exec(line) ?? [];
    if (section !== undefined) isHere = section === name;
    const [, key, value = ""] = /^\s*([\w-]+)\s*=\s*(.*?)\s*$/.exec(line) ?? [];
    if (isHere && key) values.set(key, value);
  }
  return values;
}

/** Makes texts safe to show: every secret in it becomes dots. */
export function hider(
  { password, rest }: BackupSecrets,
  rcloneConfigs: string[],
): (text: string) => string {
  const inConfigs = rcloneConfigs.flatMap((config) =>
    config.split(/\r?\n/).flatMap((line) => {
      const [, key = "", value = ""] =
        /^\s*([\w-]+)\s*=\s*(.*?)\s*$/.exec(line) ?? [];
      if (!/token|secret|pass|key|credential|bearer|account/i.test(key))
        return [];
      // The sign-in is JSON, and an error may show only a part of it.
      return [
        value,
        ...(value.match(/"[^"]{8,}"/g) ?? []).map((one) => one.slice(1, -1)),
      ];
    }),
  );
  const secrets = [password, rest?.password ?? "", ...inConfigs]
    .flatMap((value) => [value, JSON.stringify(value).slice(1, -1)])
    // Shorter ones are also in ordinary words.
    .filter((value) => value.length >= 5)
    .sort((a, b) => b.length - a.length);
  return (text) =>
    secrets.reduce((hidden, one) => hidden.replaceAll(one, "•••"), text);
}

/** Without letters that look like others, because somebody may have to type it one day. */
const letters = "abcdefghjkmnpqrstuvwxyz23456789";

/** A new password for the backups of a machine, with more than 128 bits. */
export const newBackupPassword = () =>
  Array.from({ length: 7 }, () =>
    Array.from({ length: 4 }, () => letters[randomInt(letters.length)]).join(
      "",
    ),
  ).join("-");
