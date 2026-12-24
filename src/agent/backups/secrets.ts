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
 * What rclone.conf may have. Other settings can start programs or read any file of the machine, and rclone
 * runs as root.
 */
const oauth = ["client_id", "client_secret", "token"];
const allowedSettings: Record<string, string[]> = {
  drive: [
    ...[...oauth, "scope", "root_folder_id", "team_drive"],
    "service_account_credentials",
  ],
  dropbox: oauth,
  onedrive: [...oauth, "region", "drive_id", "drive_type", "tenant"],
  box: [...oauth, "access_token", "box_sub_type", "root_folder_id"],
  pcloud: [...oauth, "hostname", "root_folder_id", "username", "password"],
  b2: ["account", "key"],
  s3: [
    ...["provider", "access_key_id", "secret_access_key", "region"],
    ...["endpoint", "location_constraint", "acl", "storage_class"],
    ...["force_path_style", "no_check_bucket", "server_side_encryption"],
  ],
  webdav: ["url", "vendor", "user", "pass"],
  sftp: ["host", "port", "user", "pass", "key_pem", "key_file_pass"],
};

/**
 * Takes one remote out of rclone.conf and writes it anew, so that rclone reads nothing that wasn't
 * understood here.
 */
export function readRemote(
  config: string,
  name: string,
): { type: string; text: string } {
  const values = new Map<string, string>();
  let isHere = false;
  let isThere = false;
  for (const line of config.split(/\r?\n/)) {
    if (!line.trim() || /^\s*[#;]/.test(line)) continue;
    const [, section] = /^\s*\[(.+)\]\s*$/.exec(line) ?? [];
    if (section !== undefined) {
      isHere = section === name;
      isThere ||= isHere;
      continue;
    }
    if (!isHere) continue;
    const [, key, value = ""] =
      /^\s*([\w.-]+)\s*=\s*(.*?)\s*$/.exec(line) ?? [];
    if (!key) {
      throw new BackupProblem(
        `rclone.conf has a line for "${name}" that isn't a setting. Make the file again with rclone.`,
      );
    }
    values.set(key, value);
  }
  if (!isThere) {
    throw new BackupProblem(
      `rclone.conf doesn't have the remote "${name}". Check the name before the colon in the path of the target.`,
    );
  }
  const type = values.get("type") ?? "";
  values.delete("type");
  const allowed = Object.hasOwn(allowedSettings, type)
    ? allowedSettings[type]!
    : undefined;
  if (!allowed) {
    throw new BackupProblem(
      `The remote "${name}" in rclone.conf has a type that can't be used here. Use one of these: ${Object.keys(allowedSettings).join(", ")}.`,
    );
  }
  const other = [...values.keys()].find((key) => !allowed.includes(key));
  if (other) {
    throw new BackupProblem(
      `The remote "${name}" in rclone.conf has the setting ${other}, which can't be used here. Remove it. Settings that can be used: ${allowed.join(", ")}.`,
    );
  }
  const lines = [...values].map(([key, value]) => `${key} = ${value}`);
  return {
    type,
    text: [`[${name}]`, `type = ${type}`, ...lines, ""].join("\n"),
  };
}

/**
 * The config that rclone uses and writes to, because some services give it a new sign-in from time to time
 * and refuse the old one. The file in Git is only where it began, until somebody puts another one there.
 */
export function placeRcloneConfig(
  remote: string,
  text: string,
  layout: BackupLayout,
): string {
  const { config, start } = layout.rclone(remote);
  const hash = shortHash(text);
  const isSameStart =
    existsSync(config) &&
    existsSync(start) &&
    readFileSync(start, "utf8") === hash;
  if (!isSameStart) {
    // In this order, a kill in between only means that it's done again.
    writeSafely(config, text);
    writeSafely(start, hash);
  }
  return config;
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
