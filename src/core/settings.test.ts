import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newHomeKey, writeHomeKey } from "./home-key.ts";
import { checkFolders, readSettings, SettingsError } from "./settings.ts";

const complete = {
  DEN_URL: "https://den.example.com",
  DEN_PASSWORD: "a long password",
  DEN_SESSION_KEY: "k".repeat(64),
};

function mistakesIn(environment: Record<string, string>) {
  try {
    readSettings(environment);
  } catch (error) {
    if (error instanceof SettingsError) return error.mistakes;
    throw error;
  }
  return [];
}

test("a den needs no more than an address, a password and a key", () => {
  const settings = readSettings(complete);
  expect(settings.port).toBe(4400);
  expect(settings.sample).toBeUndefined();
  expect(settings.github).toBeUndefined();
  expect(settings.ntfy).toBeUndefined();
});

test("a home den takes everything but its own key from the main den", () => {
  const key = newHomeKey();
  const home = {
    DEN_URL: "https://home.den.example.com",
    MAIN_DEN_URL: "https://den.example.com/",
    HOME_DEN_KEY: writeHomeKey(key),
  };
  const settings = readSettings(home);
  expect(settings.home).toEqual({ mainUrl: "https://den.example.com", key });
  // Nobody can log in with a password that stands for "none".
  expect(settings).toMatchObject({ password: "", sessionKey: "" });
  expect(settings.github).toBeUndefined();

  const [incomplete] = mistakesIn({ ...home, HOME_DEN_KEY: "half.a-key" });
  expect(incomplete).toStartWith("HOME_DEN_KEY isn't complete.");
  expect(mistakesIn({ ...home, HOME_DEN_KEY: "" })).toHaveLength(1);
  expect(
    mistakesIn({ ...home, MAIN_DEN_URL: "http://den.example.com" }),
  ).toEqual(["MAIN_DEN_URL must start with https://."]);
});

test("secrets can come from a file, and the environment wins over it", () => {
  const { DEN_PASSWORD: _, ...rest } = complete;
  const files: Record<string, string> = {
    "/secrets": `DEN_PASSWORD=pass=word 'with' $signs\nDEN_SESSION_KEY=${"o".repeat(64)}\n`,
  };
  const settings = readSettings(
    { ...rest, DEN_SECRETS: "/secrets" },
    (path) => files[path]!,
  );
  expect(settings.password).toBe("pass=word 'with' $signs");
  expect(settings.sessionKey).toBe(complete.DEN_SESSION_KEY);
});

test("a file with secrets that can't be read is a mistake", () => {
  const read = () => {
    throw new Error("EACCES");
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
    GITHUB_REPO: "https://github.com/example/homelab",
    NTFY_URL: "https://ntfy.example.com",
  });
  const names = mistakes.map((mistake) => mistake.split(" ")[0]!);
  expect(names).toEqual([
    "DEN_URL",
    "DEN_PASSWORD",
    "DEN_SESSION_KEY",
    "NTFY_TOKEN",
    "GITHUB_REPO",
    "GITHUB_TOKEN",
  ]);
});

test("ntfy needs no topics in the settings, because the app has them too", () => {
  const ntfy = { NTFY_URL: "https://ntfy.example.com", NTFY_TOKEN: "tk_1" };
  const topicsIn = (more: Record<string, string>) =>
    readSettings({ ...complete, ...ntfy, ...more }).ntfy?.topics;
  expect(topicsIn({})).toEqual([]);
  expect(topicsIn({ NTFY_TOPICS: "alerts, backups," })).toEqual([
    "alerts",
    "backups",
  ]);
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

test("the bot on GitHub is Renovate unless the settings name another", () => {
  const environment = {
    ...complete,
    GITHUB_REPO: "example/homelab",
    GITHUB_TOKEN: "token",
  };
  expect(readSettings(environment).github).toEqual({
    repo: "example/homelab",
    bot: "renovate[bot]",
    token: "token",
  });
  const { github } = readSettings({ ...environment, GITHUB_BOT: "robot" });
  expect(github?.bot).toBe("robot");
});

test("only development gets the sample system and its simple password by itself", () => {
  const settings = readSettings({ NODE_ENV: "development", PORT: "5000" });
  expect(settings.sample).toBe("homelab");
  expect(settings.url.origin).toBe("http://localhost:5000");

  const mistakes = mistakesIn({ SAMPLE: "calm" });
  expect(mistakes.join()).toContain("DEN_PASSWORD");
});

test("development with an address of its own is a real den", () => {
  const real = readSettings({ ...complete, NODE_ENV: "development" });
  expect(real.sample).toBeUndefined();
});

test("the sample system keeps its data apart from a real homelab", () => {
  const real = readSettings(complete);
  const sample = readSettings({ ...complete, SAMPLE: "homelab" });
  expect(real.dataFolder).toBe("/data");
  expect(sample.dataFolder).toBe("/data/sample");
});

test("a data folder that can't be used stops the start with a sentence", () => {
  const folder = mkdtempSync(join(tmpdir(), "snakeden-"));
  checkFolders({ dataFolder: join(folder, "new") });
  // Even root can't make a folder below a file.
  writeFileSync(join(folder, "file"), "");
  const dataFolder = join(folder, "file", "data");
  expect(() => checkFolders({ dataFolder })).toThrow(
    `DEN_DATA points to ${dataFolder}`,
  );
  rmSync(folder, { recursive: true });
});

// Root may write to every file.
test.skipIf(process.getuid?.() === 0)(
  "a restored file that the den can't write to stops the start with a sentence",
  () => {
    const folder = mkdtempSync(join(tmpdir(), "snakeden-"));
    const file = (name: string, mode: number) => {
      writeFileSync(join(folder, name), "");
      chmodSync(join(folder, name), mode);
    };
    const check = () => checkFolders({ dataFolder: folder });
    file("snakeden.sqlite", 0o600);
    file("snakeden.sqlite.old", 0o400);
    file("notes.txt", 0o400);
    expect(check).not.toThrow();
    file("vapid.json", 0o400);
    expect(check).toThrow(
      `chown -R ${process.getuid?.()} ${join(folder, "vapid.json")}`,
    );
    rmSync(folder, { recursive: true });
  },
);
