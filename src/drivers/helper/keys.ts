import {
  chmodSync,
  closeSync,
  fsyncSync,
  linkSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { Problem } from "../../core/drivers.ts";
import { hideInLog } from "../../core/log.ts";
import { isKeyPair, type KeyPair, newKeyPair } from "../../helper/seal.ts";
import type { MachineStore } from "./store.ts";

/** Someone wrote this into the file because the pair is lost for good. */
const startOver = "new";

/**
 * Reads the pair that proves to machines that they talk to this den, or makes it for the first machine.
 * Every helper is tied to it, so a missing or broken file is a `Problem` for as long as a machine needs it.
 */
export function denKeys(
  folder: string,
  store: Pick<MachineStore, "hasKeys" | "dropKeys">,
): KeyPair {
  const path = join(folder, "helper-key.json");
  let text = read(path);
  if (text?.trim() === startOver) {
    // In this order, a den that stops in between does both once more.
    store.dropKeys();
    writePair(folder, (draft) => renameSync(draft, path));
    text = read(path);
  } else if (text === undefined && !store.hasKeys()) {
    writePair(folder, (draft) => {
      try {
        // Unlike a rename, this never replaces a file.
        linkSync(draft, path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    });
    text = read(path);
  }
  const { publicKey, privateKey } = parse(text ?? "");
  if (
    typeof publicKey !== "string" ||
    typeof privateKey !== "string" ||
    !isKeyPair({ publicKey, privateKey })
  ) {
    throw new Problem(
      `SnakeDen's file helper-key.json is ${text === undefined ? "missing" : "damaged"}. Restore it from a backup. If there is none, write the word "${startOver}" into it and set up every machine again.`,
      503,
    );
  }
  // A copy from another den may have become readable for others.
  chmodSync(path, 0o600);
  hideInLog([privateKey]);
  return { publicKey, privateKey };
}

function read(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** The file gets its name only when it's complete and on the disk, where a power cut can't undo it. */
function writePair(folder: string, place: (draft: string) => void): void {
  const draft = join(folder, `helper-key.${process.pid}.tmp`);
  rmSync(draft, { force: true });
  try {
    writeFileSync(draft, `${JSON.stringify(newKeyPair())}\n`, {
      flag: "wx",
      mode: 0o600,
      flush: true,
    });
    place(draft);
  } finally {
    rmSync(draft, { force: true });
  }
  const names = openSync(folder, "r");
  try {
    fsyncSync(names);
  } finally {
    closeSync(names);
  }
}

function parse(json: string): Record<string, unknown> {
  try {
    return Object(JSON.parse(json));
  } catch {
    return {};
  }
}
