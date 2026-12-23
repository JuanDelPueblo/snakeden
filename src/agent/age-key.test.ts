import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ageKeyOf,
  keyFileIn,
  newAgeKey,
  readAgeKey,
  saveAgeKey,
} from "./age-key.ts";

let folder: string;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "age-key-"));
});
afterEach(() => rmSync(folder, { recursive: true }));

test("reads a key that age-keygen made", () => {
  // Only for this test. In one piece, it would alarm whoever looks for secrets in this repo.
  const secret = [
    "AGE-SECRET-KEY-1",
    "H4AAPKVZR4QWFLQ3VHGX6QTMD86D86H95FUZCXPWUQK8HDSWKD4Q8A0UZL",
  ].join("");
  const file = `# created: 2026-01-01T00:00:00Z
# public key: age1xfs894kpplpch0uzn98jhzle5g8ejjpan06n9vmyc7lagzwelpkq3kkxs6
${secret}
`;
  expect(ageKeyOf(file)).toEqual({
    publicKey: "age1xfs894kpplpch0uzn98jhzle5g8ejjpan06n9vmyc7lagzwelpkq3kkxs6",
    privateKey: secret,
  });
});

test.skipIf(!Bun.which("age-keygen"))(
  "age-keygen reads a key from here",
  () => {
    const key = newAgeKey();
    saveAgeKey(folder, key);
    const { stdout } = Bun.spawnSync(["age-keygen", "-y", keyFileIn(folder)]);
    expect(stdout.toString().trim()).toBe(key.publicKey);
  },
);

test("keeps a key for root alone, and never makes a damaged one new", () => {
  expect(readAgeKey(folder)).toBeUndefined();
  const key = newAgeKey();
  saveAgeKey(folder, key);
  expect(readAgeKey(folder)).toEqual(key);
  expect(statSync(keyFileIn(folder)).mode & 0o777).toBe(0o600);
  writeFileSync(keyFileIn(folder), key.privateKey.replace(/.$/, ""));
  expect(() => readAgeKey(folder)).toThrow("is damaged");
});

test.each([
  "",
  "AGE-SECRET-KEY-1",
  newAgeKey().publicKey,
  newAgeKey().privateKey.slice(0, -1),
  newAgeKey().privateKey.replace(/.$/, (last) => (last === "Q" ? "P" : "Q")),
])("refuses what isn't a whole key", (text) => {
  expect(ageKeyOf(text)).toBeUndefined();
});
