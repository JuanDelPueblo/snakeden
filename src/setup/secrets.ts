import { randomBytes } from "node:crypto";
import {
  chmod,
  chown,
  mkdir,
  open,
  readFile,
  rename,
  rm,
  stat,
  readdir,
} from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { hideInLog } from "../core/log.ts";
import { nameIn, parseValues } from "../core/values.ts";
import { secretFiles } from "./layout.ts";
import type { Step } from "./types.ts";

export { parseValues };

/** `file` is one of `secretFiles`, below `folder`. Empty when the file is missing. */
export async function readSecrets(
  folder: string,
  file: string,
): Promise<Record<string, string>> {
  const values = parseValues(await readText(join(folder, file)));
  hide(file, values);
  return values;
}

/** These values replace the old ones with the same names. Everything else in the file stays. */
export async function writeSecrets(
  folder: string,
  file: string,
  values: Record<string, string>,
): Promise<void> {
  for (const [name, value] of Object.entries(values)) {
    if (!/^[A-Za-z_]\w*$/.test(name)) throw new Error(`Bad name: ${name}`);
    if (/[\n\r\0]/.test(value)) {
      throw new Error(`${name} has a line break in it.`);
    }
  }
  hide(file, values);
  const path = join(folder, file);
  await makeFolders(folder, dirname(path));
  const text = await readText(path);
  const old = parseValues(text);
  const changed = Object.entries(values).filter(
    ([name, value]) => old[name] !== value,
  );
  if (changed.length === 0) {
    if (text !== "") {
      await chmod(path, 0o600);
      await giveToApp(path);
    }
    return;
  }
  const names = new Set(changed.map(([name]) => name));
  const kept = text
    .split(/\r?\n/)
    .filter((line) => line !== "" && !names.has(nameIn(line) ?? ""));
  const lines = [
    ...kept,
    ...changed.map(([name, value]) => `${name}=${value}`),
  ];
  await replaceFile(path, `${lines.join("\n")}\n`);
}

const secretName =
  /(PASS(WORD|WD|PHRASE|KEY)?S?$|PASSWORD|PASSWD|PASSKEY|SECRET|TOKEN|API_?KEY|CREDENTIAL|(^|[^A-Z])(KEY|PWD)S?$|(BASIC|DIGEST)AUTH\.USERS$|AUTHORIZATION$)/;
/** These names say where a secret is, or that it isn't one. */
const harmlessName = /(_FILE|_PATH|PUBLIC_?KEYS?|_TTL|_EXPIRY)$/;

export function isSecretName(name: string): boolean {
  const upper = name.toUpperCase();
  return secretName.test(upper) && !harmlessName.test(upper);
}

/** So that no message shows them, whoever wrote it. */
export async function hideSaved(folder: string): Promise<void> {
  for (const file of Object.values(secretFiles)) {
    await readSecrets(folder, file);
  }
  const names = await readdir(join(folder, "secrets")).catch(() => []);
  // The .env of a part that setup took over. It holds ordinary settings too.
  for (const name of names.filter((name) => name.endsWith(".compose.env"))) {
    const text = await readText(join(folder, "secrets", name));
    const values = Object.entries(
      parseValues(text.replace(/^\s*export\s+/gm, "")),
    )
      .filter(([name]) => isSecretName(name))
      .flatMap(([, value]) => [value, value.replace(/^(["'])(.*)\1.*$/, "$2")]);
    hideInLog(
      values.map((value) => value.trim()).filter((value) => value.length >= 6),
    );
  }
}

/** Letters and digits only, so that it fits into every file and address. */
export function newSecret(length = 64): string {
  const secret = randomBytes(Math.ceil(length / 2))
    .toString("hex")
    .slice(0, length);
  hideInLog([secret]);
  return secret;
}

/** Only root can open the folders below `folder`. */
async function makeFolders(folder: string, inner: string) {
  await mkdir(inner, { recursive: true, mode: 0o700 });
  for (let at = inner; relative(folder, at) !== ""; at = dirname(at)) {
    await chmod(at, 0o700);
  }
}

/** What Komodo backs up holds tokens and password hashes, so it's as secret as the rest. */
const closedFolders = ["secrets", "backups"];

/**
 * Closes the folders again when they are open to others. Someone may have put them back from a copy,
 * which rarely keeps owners and modes, or Docker may have made one of them.
 */
export function protectStep(folder: string): Step {
  const isRoot = process.getuid?.() === 0;
  async function wrong() {
    const paths: string[] = [];
    for (const name of closedFolders) {
      const path = join(folder, name);
      const found = await statOf(path);
      if (!found) continue;
      if (found.mode & 0o077 || (isRoot && found.uid !== 0)) paths.push(path);
    }
    const den = join(folder, secretFiles.den);
    const file = await statOf(den);
    const isUnreadable = isRoot && file !== undefined && file.uid !== 1000;
    return { paths, den: isUnreadable ? den : undefined };
  }
  return {
    id: "protect",
    title: "Protect the secrets",
    needed: async () => {
      const { paths, den } = await wrong();
      return [
        ...paths.map((path) => `Let only root open ${path}`),
        ...(den ? [`Let SnakeDen read ${den}`] : []),
      ];
    },
    apply: async () => {
      const { paths, den } = await wrong();
      for (const path of paths) {
        await chmod(path, 0o700);
        if (isRoot) await chown(path, 0, 0);
      }
      if (!den) return;
      await chmod(den, 0o600);
      await giveToApp(den);
    },
  };
}

function statOf(path: string) {
  return stat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
}

/** Nobody ever sees half a file, also when the power fails. */
async function replaceFile(path: string, text: string) {
  const temporary = `${path}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    const file = await open(temporary, "wx", 0o600);
    try {
      await file.writeFile(text);
      await file.sync();
    } finally {
      await file.close();
    }
    await giveToApp(temporary);
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

/**
 * Apps such as the den don't run as root and read their file themselves. On the machine, nobody else
 * gets to it, because the folders above belong to root.
 */
async function giveToApp(path: string) {
  if (dirname(path).endsWith("/secrets/apps") && process.getuid?.() === 0) {
    await chown(path, 1000, 1000);
  }
}

async function readText(path: string): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}

function hide(file: string, values: Record<string, string>) {
  if (!file.startsWith("secrets/")) return;
  // A short one is a user name such as "admin", and hiding it would garble every text.
  hideInLog(Object.values(values).filter((value) => value.length >= 12));
}
