import { createECDH } from "node:crypto";
import { chmodSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { generateVAPIDKeys } from "web-push";

/** The key pair that proves to a push service that a message comes from this den. */
export type VapidKeys = { publicKey: string; privateKey: string };

/**
 * Reads the pair from `vapid.json`, or makes it on the first start. Every device is tied to the
 * pair, so a broken file stops the den instead of being replaced.
 */
export function vapidKeys(folder: string): VapidKeys {
  const path = join(folder, "vapid.json");
  try {
    // "wx" fails when the file exists.
    writeFileSync(path, `${JSON.stringify(generateVAPIDKeys())}\n`, {
      flag: "wx",
      mode: 0o600,
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    // A copy from another den may have become readable for others.
    chmodSync(path, 0o600);
  }

  const { publicKey, privateKey } = parse(readFileSync(path, "utf8"));
  const isPair =
    typeof publicKey === "string" &&
    typeof privateKey === "string" &&
    publicKey === publicKeyOf(privateKey);
  if (!isPair) {
    throw new Error(
      `${path} is damaged. Restore it from a backup. If there is none, delete it and turn on notifications again on every device.`,
    );
  }
  return { publicKey, privateKey };
}

export const newVapidKeys = (): VapidKeys => generateVAPIDKeys();

/** Takes over the pair of the main den, to which the devices are tied. */
export function saveVapidKeys(folder: string, keys: VapidKeys): void {
  if (keys.publicKey !== publicKeyOf(keys.privateKey)) {
    throw new Error("The keys for notifications don't fit together.");
  }
  const path = join(folder, "vapid.json");
  writeFileSync(`${path}.tmp`, `${JSON.stringify(keys)}\n`, { mode: 0o600 });
  renameSync(`${path}.tmp`, path);
}

function parse(json: string): Record<string, unknown> {
  try {
    return Object(JSON.parse(json));
  } catch {
    return {};
  }
}

function publicKeyOf(privateKey: string): string | undefined {
  try {
    const curve = createECDH("prime256v1");
    curve.setPrivateKey(privateKey, "base64url");
    return curve.getPublicKey("base64url");
  } catch {
    return undefined;
  }
}
