import { afterEach, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  offeredPeripheryKey,
  peripheryKey,
  type Place,
  usePeripheryKey,
} from "./periphery.ts";

const folder = mkdtempSync(join(tmpdir(), "snakeden-periphery-"));
afterEach(() => rmSync(folder, { recursive: true, force: true }));
const place = { root: join(folder, "komodo") } as Place;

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
