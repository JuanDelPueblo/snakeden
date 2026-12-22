import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hideInLog } from "../../core/log.ts";
import { isKeyPair, type KeyPair, newKeyPair } from "../../helper/seal.ts";

/**
 * Reads the pair that proves to machines that they talk to this den, or makes it. Every helper is tied
 * to it, so a broken file is never replaced.
 */
export function denKeys(folder: string): KeyPair {
  const path = join(folder, "helper-key.json");
  try {
    // "wx" fails when the file exists.
    writeFileSync(path, `${JSON.stringify(newKeyPair())}\n`, {
      flag: "wx",
      mode: 0o600,
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    // A copy from another den may have become readable for others.
    chmodSync(path, 0o600);
  }

  const { publicKey, privateKey } = parse(readFileSync(path, "utf8"));
  if (
    typeof publicKey !== "string" ||
    typeof privateKey !== "string" ||
    !isKeyPair({ publicKey, privateKey })
  ) {
    throw new Error(
      `${path} is damaged. Restore it from a backup. If there is none, delete it and add every machine again.`,
    );
  }
  hideInLog([privateKey]);
  return { publicKey, privateKey };
}

function parse(json: string): Record<string, unknown> {
  try {
    return Object(JSON.parse(json));
  } catch {
    return {};
  }
}
