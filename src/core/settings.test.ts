import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkFolders, readSettings, SettingsError } from "./settings.ts";

const machines = `
[[machine]]
name = "Home server"
system = "truenas"
komodo_server = "home"
truenas = { url = "https://nas.example.com" }

[[machine]]
name = "Attic NAS"
system = "truenas"
komodo_server = "attic"
truenas = { url = "https://attic.example.com" }
`;
const complete = {
  DEN_URL: "https://den.example.com",
  DEN_PASSWORD: "a long password",
  DEN_SESSION_KEY: "k".repeat(64),
  KOMODO_URL: "http://komodo:9120",
  KOMODO_KEY: "key",
  KOMODO_SECRET: "secret",
  TRUENAS_KEY: "shared",
};

function mistakesIn(environment: Record<string, string>, file = machines) {
  try {
    readSettings(environment, () => file);
  } catch (error) {
    if (error instanceof SettingsError) return error.mistakes;
    throw error;
  }
  return [];
}

test("a machine's own TrueNAS key wins over the shared one", () => {
  const settings = readSettings(
    { ...complete, TRUENAS_KEY_HOME_SERVER: "own" },
    () => machines,
  );
  expect(settings.trueNasKeys.get("home-server")).toBe("own");
  expect(settings.trueNasKeys.get("attic-nas")).toBe("shared");
  expect(settings.port).toBe(4400);
  expect(settings.sample).toBeUndefined();
});

test("secrets can come from a file, and the environment wins over it", () => {
  const { DEN_PASSWORD: _, ...rest } = complete;
  const files: Record<string, string> = {
    "/secrets": "DEN_PASSWORD=pass=word 'with' $signs\nKOMODO_KEY=other\n",
    "/config/machines.toml": machines,
  };
  const settings = readSettings(
    { ...rest, DEN_SECRETS: "/secrets" },
    (path) => files[path]!,
  );
  expect(settings.password).toBe("pass=word 'with' $signs");
  expect(settings.komodo?.key).toBe("key");
});

test("a file with secrets that can't be read is a mistake", () => {
  const read = (path: string) => {
    if (path === "/secrets") throw new Error("EACCES");
    return machines;
  };
  expect(() =>
    readSettings({ ...complete, DEN_SECRETS: "/secrets" }, read),
  ).toThrow("DEN_SECRETS points to /secrets");
});

test("every mistake is listed at once, with the name of its variable", () => {
  const mistakes = mistakesIn({
    DEN_URL: "den.example.com",
    DEN_PASSWORD: "short",
    DEN_SESSION_KEY: "short",
    KOMODO_KEY: "key",
    NTFY_URL: "https://ntfy.example.com",
    TRUENAS_KEY_HOME_SERVER: "own",
  });
  const names = mistakes.map((mistake) => mistake.split(" ")[0]!);
  expect(names).toEqual([
    "DEN_URL",
    "DEN_PASSWORD",
    "DEN_SESSION_KEY",
    "KOMODO_URL",
    "KOMODO_SECRET",
    "TRUENAS_KEY",
    "NTFY_TOKEN",
    "NTFY_TOPICS",
  ]);
  expect(mistakes[5]).toContain("TRUENAS_KEY_ATTIC_NAS");
});

test("the den needs https, except on the computer that it runs on", () => {
  const mistakes = (url: string) => mistakesIn({ ...complete, DEN_URL: url });
  for (const url of [
    "http://den.example.com",
    "http://192.0.2.7:4400",
    "http://localhost.example.com",
    "http://127.example.com",
  ]) {
    expect(mistakes(url)).toEqual([expect.stringContaining("https://")]);
  }
  for (const url of [
    "https://den.example.com",
    "http://localhost:4400",
    "http://127.0.0.1:4400",
    "http://[::1]:4400",
  ]) {
    expect(mistakes(url)).toEqual([]);
  }
});

test("a mistake in the machine list names the file", () => {
  const [mistake] = mistakesIn(complete, "[[machine]]");
  expect(mistake).toContain("/config/machines.toml");
  expect(mistake).toContain("name is missing");
});

test("the token for GitHub and its repository only make sense together", () => {
  const github = `${machines}\n[github]\nrepo = "example/homelab"\n`;
  const environment = { ...complete, GITHUB_TOKEN: "token" };
  expect(readSettings(environment, () => github).github).toEqual({
    repo: "example/homelab",
    bot: "renovate[bot]",
    token: "token",
  });
  expect(readSettings(complete, () => machines).github).toBeUndefined();
  expect(mistakesIn(complete, github)).toEqual([
    expect.stringContaining("GITHUB_TOKEN is missing"),
  ]);
  expect(mistakesIn(environment)).toEqual([
    expect.stringContaining("no [github]"),
  ]);
  const address = github.replace("example/homelab", "https://github.com/a/b");
  expect(mistakesIn(environment, address)).toEqual([
    expect.stringContaining('"owner/name"'),
  ]);
});

test("only development gets the sample system and its simple password by itself", () => {
  const settings = readSettings({ NODE_ENV: "development", PORT: "5000" });
  expect(settings.sample).toBe("homelab");
  expect(settings.url.origin).toBe("http://localhost:5000");

  const mistakes = mistakesIn({ SAMPLE: "calm" });
  expect(mistakes.join()).toContain("DEN_PASSWORD");
});

test("a data folder that can't be used stops the start with a sentence", () => {
  const folder = mkdtempSync(join(tmpdir(), "snakeden-"));
  checkFolders({ dataFolder: join(folder, "new"), machines: [] });
  // Even root can't make a folder below a file.
  writeFileSync(join(folder, "file"), "");
  const dataFolder = join(folder, "file", "data");
  expect(() => checkFolders({ dataFolder, machines: [] })).toThrow(
    `DEN_DATA points to ${dataFolder}`,
  );
  rmSync(folder, { recursive: true });
});
