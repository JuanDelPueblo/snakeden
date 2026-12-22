import {
  accessSync,
  constants,
  mkdirSync,
  readdirSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseValues } from "./values.ts";
import {
  type GithubConfig,
  type MachineConfig,
  parseGithub,
  parseMachines,
} from "./machine-list.ts";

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
  /** When set, everything below it is empty. */
  sample?: SampleKind;
  machines: MachineConfig[];
  komodo?: { url: string; key: string; secret: string };
  /** By machine id. */
  trueNasKeys: Map<string, string>;
  ntfy?: { url: string; token: string; topics: string[] };
  github?: GithubConfig & { token: string };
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
    machines: [],
    trueNasKeys: new Map(),
  };
  if (sample) {
    settings.sample = sample;
    // Nothing made up may end up in the database of a real homelab.
    settings.dataFolder = join(settings.dataFolder, "sample");
  } else {
    const { machines, github } = readMachineList();
    settings.machines = machines;
    settings.komodo = {
      url: needUrl("KOMODO_URL", "https://komodo.example.com"),
      key: need("KOMODO_KEY", "Create an API key in Komodo."),
      secret: need(
        "KOMODO_SECRET",
        "Komodo shows it once, when you create the API key.",
      ),
    };
    for (const machine of settings.machines) {
      if (!machine.truenas) continue;
      const own = `TRUENAS_KEY_${machine.id.toUpperCase().replaceAll("-", "_")}`;
      const key = read(own) ?? read("TRUENAS_KEY");
      if (key) settings.trueNasKeys.set(machine.id, key);
      else {
        mistakes.push(
          `TRUENAS_KEY is missing. Set it, or ${own}, to an API key from ${machine.name}.`,
        );
      }
    }
    const usesNtfy = ["NTFY_URL", "NTFY_TOKEN", "NTFY_TOPICS"].some(read);
    if (usesNtfy) {
      settings.ntfy = {
        url: needUrl("NTFY_URL", "https://ntfy.example.com"),
        token: need("NTFY_TOKEN", "Create a read-only token in ntfy."),
        topics: need(
          "NTFY_TOPICS",
          "List the topics to follow, separated by commas.",
        )
          .split(",")
          .map((topic) => topic.trim())
          .filter(Boolean),
      };
    }
    if (github) {
      settings.github = {
        ...github,
        token: need(
          "GITHUB_TOKEN",
          `Create a token on GitHub for ${github.repo}, or remove [github] from the machine list.`,
        ),
      };
    } else if (machines.length > 0 && read("GITHUB_TOKEN")) {
      mistakes.push(
        "GITHUB_TOKEN is set, but the machine list has no [github]. Add it, or remove the token.",
      );
    }
  }

  if (mistakes.length > 0) throw new SettingsError(mistakes);
  return settings;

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
      // KOMODO_URL alone is in .env for `bun run deploy`.
      const isReal = read("KOMODO_URL") && read("DEN_URL");
      return development && !isReal ? "homelab" : undefined;
    }
    const kind = sampleKinds.find((candidate) => candidate === value);
    if (!kind) {
      mistakes.push(
        `SAMPLE has an unknown value. Use ${sampleKinds.join(", ")}, or remove it to manage real machines.`,
      );
    }
    return kind;
  }

  function readMachineList(): {
    machines: MachineConfig[];
    github?: GithubConfig;
  } {
    const path = read("DEN_MACHINES") ?? "/config/machines.toml";
    let toml: string;
    try {
      toml = readFile(path);
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      mistakes.push(
        code === "EACCES"
          ? `DEN_MACHINES points to ${path}, which user ${process.getuid?.()} may not read. Let everyone read the file, with: chmod a+r`
          : code === "EISDIR"
            ? `DEN_MACHINES points to ${path}, which is a folder. Docker makes one when the file is missing. Remove it and put your machine list there.`
            : `DEN_MACHINES points to ${path}, which can't be read. Put your machine list there, or set DEN_MACHINES to its place.`,
      );
      return { machines: [] };
    }
    try {
      return { machines: parseMachines(toml), github: parseGithub(toml) };
    } catch (error) {
      mistakes.push(
        `The machine list at ${path} (DEN_MACHINES) has a mistake. ${(error as Error).message}`,
      );
      return { machines: [] };
    }
  }
}

/** Finds folders that the den can't write to, before that breaks something in a confusing way. */
export function checkFolders({
  dataFolder,
  machines,
}: Pick<Settings, "dataFolder" | "machines">): void {
  const mistakes: string[] = [];
  if (!isUsableFolder(dataFolder)) {
    mistakes.push(
      `DEN_DATA points to ${dataFolder}, where user ${process.getuid?.()} can't write. Put a volume there that belongs to this user.`,
    );
  } else {
    // Someone who restores a backup often does it as root. Copies that they keep next to it don't matter.
    const own =
      /^(snakeden\.sqlite(-wal|-shm|-journal|\.unfinished)?|vapid\.json|backup)$/;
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
  // Only the check of a TrueNAS fingerprint needs it.
  const needsTemporary = machines.some(
    ({ truenas }) => truenas?.certificateSha256,
  );
  if (needsTemporary && !isUsableFolder(tmpdir())) {
    mistakes.push(
      `Nothing can be written to ${tmpdir()}, which certificate_sha256 in the machine list needs. Add "tmpfs: /tmp" to the service in your Compose file.`,
    );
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
    settings.password,
    settings.sessionKey,
    settings.komodo?.key,
    settings.komodo?.secret,
    settings.ntfy?.token,
    settings.github?.token,
    ...settings.trueNasKeys.values(),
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
