import {
  accessSync,
  constants,
  mkdirSync,
  readdirSync,
  readFileSync,
} from "node:fs";
import { join } from "node:path";
import { type HomeKey, readHomeKey, tokenOf } from "./home-key.ts";
import { parseValues } from "./values.ts";

/** Which pretend homelab to show instead of the real one. */
export const sampleKinds = ["homelab", "calm", "empty"] as const;
export type SampleKind = (typeof sampleKinds)[number];

export type Settings = {
  url: URL;
  port: number;
  password: string;
  sessionKey: string;
  dataFolder: string;
  development: boolean;
  /** Set for a den at home. The main den, without a path, and its key. Everything else comes from there. */
  home?: { mainUrl: string; key: HomeKey };
  /** When set, everything below it is empty. */
  sample?: SampleKind;
  /** `topics` is only the start. The den keeps its own list. */
  ntfy?: { url: string; token: string; topics: string[] };
  /** The repository that holds the config of all apps, where a bot proposes new versions. */
  github?: {
    /** "owner/name" */
    repo: string;
    /** The account of the bot. */
    bot: string;
    token: string;
    /** Can only read the repository. Every machine gets it. */
    machinesToken?: string;
  };
};

type Environment = Record<string, string | undefined>;

/** Lists every mistake at once, so that nobody has to restart the den once per mistake. */
export class SettingsError extends Error {
  override name = "SettingsError";
  constructor(readonly mistakes: string[]) {
    super(
      `The settings need a change:\n${mistakes.map((mistake) => `- ${mistake}`).join("\n")}`,
    );
  }
}

const defaultPort = 4400;

export function readSettings(
  environment: Environment,
  readFile: (path: string) => string = (path) => readFileSync(path, "utf8"),
): Settings {
  const mistakes: string[] = [];
  environment = { ...readSecretsFile(), ...environment };
  const development = environment.NODE_ENV === "development";
  const read = (name: string) => environment[name]?.trim() || undefined;
  const need = (name: string, fix: string): string => {
    const value = read(name);
    if (value === undefined) mistakes.push(`${name} is missing. ${fix}`);
    return value ?? "";
  };
  const needUrl = (name: string, example: string): string => {
    const value = need(name, `Set it to an address such as ${example}.`);
    if (value !== "" && !isWebAddress(value)) {
      mistakes.push(
        `${name} isn't a web address. Write it like ${example}, with http:// or https:// in front.`,
      );
    }
    return value;
  };

  const port = Number(read("PORT") ?? defaultPort);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    mistakes.push("PORT isn't a port. Set it to a number such as 4400.");
  }

  const sample = readSample();
  if (development && sample) {
    environment = {
      DEN_URL: `http://localhost:${port}`,
      DEN_PASSWORD: "snakeden",
      DEN_SESSION_KEY: "only for development, never for a real homelab",
      DEN_DATA: ".data",
      ...environment,
    };
  }

  const url = needUrl("DEN_URL", "https://den.example.com");
  if (isWebAddress(url) && !/^\/?$/.test(url.replace(/^\w+:\/\/[^/]+/, ""))) {
    mistakes.push(
      "DEN_URL has something after the host name. Remove it, because SnakeDen needs a host name of its own.",
    );
  }
  if (isWebAddress(url) && !isPrivateLine(new URL(url))) {
    mistakes.push(
      "DEN_URL must start with https://. Without it, anyone on the way can read the password.",
    );
  }
  const home = readHome();
  // The login of the main den is good for the home den too.
  if (read("MAIN_DEN_URL")) {
    environment = {
      ...environment,
      ...{ DEN_PASSWORD: "x".repeat(32), DEN_SESSION_KEY: "x".repeat(32) },
    };
  }
  need("DEN_PASSWORD", "Choose one with at least 12 characters.");
  // Spaces at the ends may be part of it.
  const password = environment.DEN_PASSWORD ?? "";
  if (
    password.trim() !== "" &&
    password.length < 12 &&
    !(development && sample)
  ) {
    mistakes.push(
      "DEN_PASSWORD is too short. Choose one with at least 12 characters.",
    );
  }
  const sessionKey = need(
    "DEN_SESSION_KEY",
    "Make one with: openssl rand -hex 32",
  );
  if (sessionKey !== "" && sessionKey.length < 32) {
    mistakes.push(
      "DEN_SESSION_KEY is too short. Make a new one with: openssl rand -hex 32",
    );
  }

  const settings: Settings = {
    url: isWebAddress(url) ? new URL(url) : new URL("http://localhost"),
    port,
    password,
    sessionKey,
    dataFolder: read("DEN_DATA") ?? "/data",
    development,
    ...(home && { home, password: "", sessionKey: "" }),
  };
  if (home) {
    if (mistakes.length > 0) throw new SettingsError(mistakes);
    return settings;
  }
  if (sample) {
    settings.sample = sample;
    // Nothing made up may end up in the database of a real homelab.
    settings.dataFolder = join(settings.dataFolder, "sample");
  } else {
    const usesNtfy = ["NTFY_URL", "NTFY_TOKEN", "NTFY_TOPICS"].some(read);
    if (usesNtfy) {
      settings.ntfy = {
        url: needUrl("NTFY_URL", "https://ntfy.example.com"),
        token: need("NTFY_TOKEN", "Create a read-only token in ntfy."),
        topics: (read("NTFY_TOPICS") ?? "")
          .split(",")
          .map((topic) => topic.trim())
          .filter(Boolean),
      };
    }
    const github = ["REPO", "BOT", "TOKEN", "MACHINES_TOKEN"];
    if (github.some((name) => read(`GITHUB_${name}`))) {
      const repo = need(
        "GITHUB_REPO",
        'Set it to the repository with the config of your apps, like "owner/name".',
      );
      if (repo !== "" && !/^[\w.-]+\/[\w.-]+$/.test(repo)) {
        mistakes.push('GITHUB_REPO must look like "owner/name".');
      }
      settings.github = {
        repo,
        bot: read("GITHUB_BOT") ?? "renovate[bot]",
        token: need(
          "GITHUB_TOKEN",
          "Create a token on GitHub that can use this repository.",
        ),
      };
      const machinesToken = read("GITHUB_MACHINES_TOKEN");
      if (machinesToken) {
        settings.github.machinesToken = machinesToken;
        if (machinesToken === settings.github.token) {
          mistakes.push(
            "GITHUB_MACHINES_TOKEN is the same as GITHUB_TOKEN. Create another one that can only read, because every machine gets it.",
          );
        }
      }
    }
  }

  if (mistakes.length > 0) throw new SettingsError(mistakes);
  return settings;

  function readHome(): Settings["home"] {
    if (!read("MAIN_DEN_URL")) return undefined;
    const mainUrl = needUrl("MAIN_DEN_URL", "https://den.example.com");
    const key = readHomeKey(
      need("HOME_DEN_KEY", "The main den makes it. Add the home den there."),
    );
    if (!key && read("HOME_DEN_KEY")) {
      mistakes.push(
        "HOME_DEN_KEY isn't complete. Remove the home den in the main den, and add it again.",
      );
    }
    if (isWebAddress(mainUrl) && !isPrivateLine(new URL(mainUrl))) {
      mistakes.push("MAIN_DEN_URL must start with https://.");
    }
    return isWebAddress(mainUrl) && key
      ? { mainUrl: new URL(mainUrl).origin, key }
      : undefined;
  }

  function readSecretsFile(): Environment {
    const path = environment.DEN_SECRETS?.trim();
    if (!path) return {};
    try {
      return parseValues(readFile(path));
    } catch {
      mistakes.push(
        `DEN_SECRETS points to ${path}, which can't be read. Put the file with the secrets there, and let user ${process.getuid?.()} read it.`,
      );
      return {};
    }
  }

  function readSample(): SampleKind | undefined {
    const value = read("SAMPLE");
    if (value === undefined) {
      return development && !read("DEN_URL") ? "homelab" : undefined;
    }
    const kind = sampleKinds.find((candidate) => candidate === value);
    if (!kind) {
      mistakes.push(
        `SAMPLE has an unknown value. Use ${sampleKinds.join(", ")}, or remove it to manage real machines.`,
      );
    }
    return kind;
  }
}

/** Finds folders that the den can't write to, before that breaks something in a confusing way. */
export function checkFolders({
  dataFolder,
}: Pick<Settings, "dataFolder">): void {
  const mistakes: string[] = [];
  if (!isUsableFolder(dataFolder)) {
    mistakes.push(
      `DEN_DATA points to ${dataFolder}, where user ${process.getuid?.()} can't write. Put a volume there that belongs to this user.`,
    );
  } else {
    // Someone who restores a backup often does it as root. Copies that they keep next to it don't matter.
    const own =
      /^(snakeden\.sqlite(-wal|-shm|-journal|\.unfinished)?|vapid\.json|den-key\.json|shared\.json|backup)$/;
    const locked = readdirSync(dataFolder)
      .filter((name) => own.test(name))
      .map((name) => join(dataFolder, name))
      .filter((path) => !isWritable(path));
    if (locked.length > 0) {
      const user = process.getuid?.();
      mistakes.push(
        `User ${user} can't write to ${locked.join(" and ")}. Correct the owner with: chown -R ${user} ${locked.join(" ")}`,
      );
    }
  }
  if (mistakes.length > 0) throw new SettingsError(mistakes);
}

function isUsableFolder(folder: string): boolean {
  try {
    mkdirSync(folder, { recursive: true });
    return isWritable(folder);
  } catch {
    return false;
  }
}

function isWritable(path: string): boolean {
  try {
    accessSync(path, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** Everything that must never show up in the log. */
export function secretsOf(settings: Settings): string[] {
  return [
    settings.password || undefined,
    settings.sessionKey || undefined,
    settings.home?.key.privateKey,
    settings.home && tokenOf(settings.home.key),
    settings.ntfy?.token,
    // Nobody needs one there, but it works.
    (settings.ntfy && new URL(settings.ntfy.url).password) || undefined,
    settings.github?.token,
    settings.github?.machinesToken,
  ].filter((value) => value !== undefined);
}

/** Whether nobody can listen: with encryption, or when nothing leaves this computer. */
function isPrivateLine({ protocol, hostname }: URL): boolean {
  return (
    protocol === "https:" ||
    /^(localhost|127(\.\d+){3}|\[::1\])$/.test(hostname)
  );
}

function isWebAddress(value: string): boolean {
  return (
    URL.canParse(value) && ["http:", "https:"].includes(new URL(value).protocol)
  );
}
