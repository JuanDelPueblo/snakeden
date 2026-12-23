import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Run } from "../run.ts";

/**
 * Encrypts values as a `secrets.env` for one key. SOPS gets them in a file in memory that only root can
 * read, because everybody on a machine can see what a command is given.
 */
export async function encryptValues(
  run: Run,
  /** Should only exist in memory. */
  temporary: string,
  publicKey: string,
  values: Record<string, string>,
): Promise<string> {
  mkdirSync(temporary, { recursive: true, mode: 0o700 });
  // The service cleans up folders with this name after a kill.
  const folder = mkdtempSync(join(temporary, "seal-"));
  try {
    const file = join(folder, "values.json");
    // In a plain dotenv file, SOPS would take "\\n" for a new line.
    writeFileSync(file, JSON.stringify(values), { mode: 0o600 });
    const { code, out } = await run([
      ...["sops", "encrypt", "--age", publicKey],
      ...["--input-type", "json", "--output-type", "dotenv", file],
    ]);
    // What SOPS says could have a part of the file in it.
    if (code !== 0) throw new Error(`sops ended with ${code}.`);
    return out;
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/** What a `secrets.env` holds, read with a key that isn't on this machine yet. Empty without a file. */
export async function decryptValues(
  run: Run,
  temporary: string,
  privateKey: string,
  text: string | undefined,
): Promise<Record<string, string>> {
  if (text === undefined) return {};
  mkdirSync(temporary, { recursive: true, mode: 0o700 });
  const folder = mkdtempSync(join(temporary, "seal-"));
  try {
    const [file, keyFile] = [join(folder, "secrets.env"), join(folder, "key")];
    writeFileSync(file, text, { mode: 0o600 });
    writeFileSync(keyFile, `${privateKey}\n`, { mode: 0o600 });
    const types = ["--input-type", "dotenv", "--output-type", "json"];
    const { code, out } = await run(["sops", "decrypt", ...types, file], {
      environment: { SOPS_AGE_KEY_FILE: keyFile },
    });
    return code === 0 ? (JSON.parse(out) as Record<string, string>) : {};
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}
