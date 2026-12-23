import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AgeKey, keyFileIn, newAgeKey, saveAgeKey } from "./age-key.ts";
import { ConfigRepo } from "./apps/config-repo.ts";
import { layoutOf } from "./apps/layout.ts";
import { TestRepo } from "./apps/test-machine.ts";
import { run, type Run } from "./run.ts";
import { contentId } from "../core/content-id.ts";
import { sealSecrets } from "./seal-secrets.ts";

let folder: string;
let repo: TestRepo;
let key: AgeKey;
let commands: string[][];
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "seal-"));
  repo = new TestRepo(join(folder, "config"));
  key = newAgeKey();
  saveAgeKey(folder, key);
  commands = [];
});
afterEach(() => rmSync(folder, { recursive: true }));

const watched: Run = (command, options) => {
  commands.push(command);
  return run(command, options);
};
const temporary = () => join(folder, "temporary");

async function seal(commit: string, values: Record<string, string>) {
  const url = repo.folder;
  await new ConfigRepo({ run, folder: layoutOf(folder).repo, url }).fetch();
  return await sealSecrets(
    {
      ...{ run: watched, root: folder, machine: "home" },
      ...{ keyFile: keyFileIn(folder), publicKey: key.publicKey },
      temporary: temporary(),
    },
    {
      ...{ app: "wiki", commit },
      values: Object.entries(values).map(([name, value]) => ({ name, value })),
    },
  );
}

function open(text: string): Record<string, string> {
  const file = join(folder, "sealed.env");
  writeFileSync(file, text);
  const types = ["--input-type", "dotenv", "--output-type", "json"];
  const { stdout, stderr } = Bun.spawnSync(
    ["sops", "decrypt", ...types, file],
    {
      env: { ...process.env, SOPS_AGE_KEY_FILE: keyFileIn(folder) },
    },
  );
  if (stderr.length > 0) throw new Error(stderr.toString());
  return JSON.parse(stdout.toString());
}

test.skipIf(!Bun.which("sops"))(
  "encrypts new secrets, and keeps those that are there",
  async () => {
    const compose = "services: {}\n";
    const first = repo.save("wiki", { "compose.yaml": compose });
    const strange = 'quotes " and $HOME and\nanother = line\\n ';
    const { text, seen } = await seal(first, {
      ONE: "first secret",
      TWO: strange,
    });
    expect(text).toMatch(/^ONE=ENC\[/);
    expect(open(text)).toEqual({ ONE: "first secret", TWO: strange });
    expect(seen).toBeUndefined();

    const second = repo.save("wiki", { "secrets.env": text });
    const { text: next, seen: before } = await seal(second, {
      TWO: "second secret",
      THREE: strange,
    });
    // Nobody may put it over a file that has something newer.
    expect(before).toBe(contentId(text));
    expect(open(next)).toEqual({
      ...{ ONE: "first secret", TWO: "second secret" },
      THREE: strange,
    });
    // What didn't change stays as it is, so Git shows what did.
    expect(next.split("\n")[0]).toBe(text.split("\n")[0]!);
    expect(commands.flat().join(" ")).not.toMatch(/ secret|HOME/);
    expect(readdirSync(temporary())).toEqual([]);
  },
);

test("refuses what this machine couldn't open afterwards", async () => {
  repo.write(
    ".sops.yaml",
    `creation_rules: [{ age: ${newAgeKey().publicKey} }]\n`,
  );
  const commit = repo.save("wiki", { "compose.yaml": "services: {}\n" });
  await expect(seal(commit, { ONE: "x" })).rejects.toThrow(
    ".sops.yaml doesn't name the key of this machine",
  );
  await expect(seal("a".repeat(40), { ONE: "x" })).rejects.toThrow(
    "isn't on the main branch",
  );
});
