import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { chmod, chown, mkdir, readdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hideSecrets } from "../core/log.ts";
import { secretFiles } from "./layout.ts";
import {
  newSecret,
  protectStep,
  readSecrets,
  writeSecrets,
} from "./secrets.ts";

const folder = mkdtempSync(join(tmpdir(), "snakeden-secrets-"));
afterAll(() => rmSync(folder, { recursive: true }));
const file = "secrets/apps/app.env";
const modeOf = async (path: string) =>
  (await stat(join(folder, path))).mode & 0o777;

test("values come back exactly as they were, and others stay", async () => {
  const values = { ONE: ` a="b" #$HOME \\n 'c' `, TWO: "2", THREE: "=" };
  await writeSecrets(folder, file, values);
  await writeSecrets(folder, file, { TWO: "two", FOUR: "4" });
  expect(await readSecrets(folder, file)).toEqual({
    ...values,
    TWO: "two",
    FOUR: "4",
  });
  expect(await readSecrets(folder, "secrets/missing.env")).toEqual({});
});

test("only the owner can open them, also when the folder was there before", async () => {
  await mkdir(join(folder, "secrets/open"), { recursive: true, mode: 0o755 });
  await Bun.write(join(folder, "secrets/open/old.env"), "OLD=1\n");
  await writeSecrets(folder, "secrets/open/old.env", { OLD: "1" });
  expect(await modeOf("secrets")).toBe(0o700);
  expect(await modeOf("secrets/open")).toBe(0o700);
  expect(await modeOf("secrets/open/old.env")).toBe(0o600);
  expect(await readdir(join(folder, "secrets/open"))).toEqual(["old.env"]);
});

test("folders that came back from a copy are closed again", async () => {
  const isRoot = process.getuid!() === 0;
  await writeSecrets(folder, secretFiles.den, { DEN_PASSWORD: "1" });
  await mkdir(join(folder, "backups/komodo-daily"), { recursive: true });
  await chmod(join(folder, "secrets"), 0o755);
  await chmod(join(folder, "backups"), 0o755);
  if (isRoot) await chown(join(folder, secretFiles.den), 0, 0);

  const step = protectStep(folder);
  expect(await step.needed()).toEqual([
    `Let only root open ${folder}/secrets`,
    `Let only root open ${folder}/backups`,
    ...(isRoot ? [`Let SnakeDen read ${folder}/${secretFiles.den}`] : []),
  ]);
  await step.apply();
  expect(await step.needed()).toEqual([]);
  expect(await modeOf("secrets")).toBe(0o700);
  expect(await modeOf("backups")).toBe(0o700);
  expect(await modeOf(secretFiles.den)).toBe(0o600);
  expect(await protectStep(join(folder, "missing")).needed()).toEqual([]);
});

test("a value can't add another line", async () => {
  const write = writeSecrets(folder, file, { ONE: "1\nEVIL=1" });
  await expect(write).rejects.toThrow("ONE has a line break");
  expect(await readSecrets(folder, file)).not.toHaveProperty("EVIL");
});

test("a made secret has the length that was asked for and is never shown", () => {
  expect(newSecret()).toMatch(/^[0-9a-f]{64}$/);
  const secret = newSecret(33);
  expect(secret).toHaveLength(33);
  expect(hideSecrets(`It is ${secret}.`)).toBe("It is [hidden].");
});
