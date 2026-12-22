import { afterEach, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appsProblem,
  offeredPeripheryKey,
  peripheryKey,
  type Place,
  removePeriphery,
  usePeripheryKey,
} from "./periphery.ts";

const folder = mkdtempSync(join(tmpdir(), "snakeden-periphery-"));
afterEach(() => rmSync(folder, { recursive: true, force: true }));
const place = {
  root: join(folder, "komodo"),
  container: "snakeden-periphery",
} as Place;

const path = process.env.PATH;
afterEach(() => void (process.env.PATH = path));
/** Puts a pretend Docker first. `script` gets what Docker is asked as its arguments. */
function pretendDocker(script: string): void {
  const programs = join(folder, "bin");
  mkdirSync(programs, { recursive: true });
  writeFileSync(join(programs, "docker"), `#!/bin/sh\n${script}\n`, {
    mode: 0o755,
  });
  process.env.PATH = `${programs}:${path}`;
}
const stopped = `case "$1" in --version) echo "Docker version 29";; *) echo "Cannot connect" >&2; exit 1;; esac`;
/** Answers with these containers. */
const running = (containers: string) =>
  `case "$1" in ps) printf '${containers}';; *) echo 29;; esac`;

// komodo.test.ts starts a real Periphery with it.
test("the key is made once, only for root, and follows the file", async () => {
  const first = await peripheryKey(place);
  expect(first).toMatch(/^MCowBQYDK2VuAyEA[A-Za-z0-9+/]{43}=$/);
  expect(await peripheryKey(place)).toBe(first);
  const own = join(place.root, "snakeden");
  expect(readdirSync(own)).toEqual(["periphery.key"]);
  const key = join(own, "periphery.key");
  expect(statSync(key).mode & 0o777).toBe(0o600);
  expect(statSync(own).mode & 0o777).toBe(0o700);

  await Bun.write(key, "damaged");
  const second = await peripheryKey(place);
  expect(second).not.toBe(first);
  expect(await peripheryKey(place)).toBe(second);

  // Komodo changed the key.
  const { publicKey, privateKey } = generateKeyPairSync("x25519");
  await Bun.write(key, privateKey.export({ format: "pem", type: "pkcs8" }));
  expect(await peripheryKey(place)).toBe(
    publicKey.export({ format: "der", type: "spki" }).toString("base64"),
  );
});

test("joining anew offers a new key, and the old one stays until it's accepted", async () => {
  const old = await peripheryKey(place);
  const offered = await offeredPeripheryKey({ renew: true }, place);
  expect(offered).not.toBe(old);
  expect(await peripheryKey(place)).toBe(old);
  // The same command again.
  expect(await offeredPeripheryKey({ renew: false }, place)).toBe(offered);
  usePeripheryKey(place);
  expect(await peripheryKey(place)).toBe(offered);
  usePeripheryKey(place);
  expect(await offeredPeripheryKey({ renew: false }, place)).toBe(offered);
});

test("finds out why apps can't run before the machine joins", async () => {
  process.env.PATH = join(folder, "nothing");
  expect(await appsProblem(place)).toContain("Docker isn't installed.");
  pretendDocker("echo podman version 5");
  expect(await appsProblem(place)).toContain("Podman");
  pretendDocker(stopped);
  expect(await appsProblem(place)).toContain("Docker isn't running.");
  pretendDocker(running("other\\tghcr.io/moghtech/komodo-periphery:2\\t\\n"));
  expect(await appsProblem(place)).toContain("already has a Periphery");
  pretendDocker(running("snakeden-periphery\\tkomodo-periphery\\t2.4.0\\n"));
  expect(await appsProblem(place)).toBeUndefined();
});

test("removing leaves the notes of a Periphery that isn't ours", async () => {
  const notes = join(place.root, "keys", "core.pq");
  mkdirSync(join(place.root, "keys"), { recursive: true });
  writeFileSync(notes, "notes");
  await peripheryKey(place);
  pretendDocker(running(""));
  await removePeriphery(place);
  expect(existsSync(notes)).toBe(true);
  expect(existsSync(join(place.root, "snakeden"))).toBe(false);

  pretendDocker(running("komodo-periphery:2.4.0"));
  await removePeriphery(place);
  expect(existsSync(notes)).toBe(false);
});

test("removing waits for Docker when ours may still be there", async () => {
  pretendDocker(stopped);
  await peripheryKey(place);
  const core = join(place.root, "snakeden", "core.pub");
  writeFileSync(core, "key");
  await expect(removePeriphery(place)).rejects.toThrow(
    "Periphery can't be removed while Docker is stopped, so start Docker and try again.",
  );
  expect(existsSync(core)).toBe(true);

  // It never started, so there is nothing to wait for.
  rmSync(core);
  await removePeriphery(place);
  expect(existsSync(join(place.root, "snakeden"))).toBe(false);
});
