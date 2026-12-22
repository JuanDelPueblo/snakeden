export type MachineConfig = {
  /** The name in lower case with dashes, for example "home-server". */
  id: string;
  name: string;
  system: "debian" | "truenas";
  komodoServer: string;
  truenas?: { url: string; username: string; certificateSha256?: string };
};

/** The repository that holds the config of all apps, where a bot proposes new versions. */
export type GithubConfig = {
  /** "owner/name" */
  repo: string;
  /** The account of the bot. */
  bot: string;
};

type Table = Record<string, unknown>;

const fingerprint = /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/i;

/** Reads the machine list and explains the first mistake it finds. */
export function parseMachines(toml: string): MachineConfig[] {
  const list = (Bun.TOML.parse(toml) as Table).machine;
  if (!Array.isArray(list) || list.length === 0) {
    throw new Error("The machine list has no [[machine]] entries.");
  }

  const machines = list.map((entry, index) =>
    parseMachine(entry as Table, index + 1),
  );
  for (const key of ["name", "id", "komodoServer"] as const) {
    const values = machines.map((machine) => machine[key]);
    const repeated = values.find((value, i) => values.indexOf(value) !== i);
    if (repeated) throw new Error(`Two machines use "${repeated}".`);
  }
  return machines;
}

/** Reads the optional `[github]` table of the same file. */
export function parseGithub(toml: string): GithubConfig | undefined {
  const { github } = Bun.TOML.parse(toml) as Table;
  if (github === undefined) return undefined;
  const settings = github as Table;
  const repo = text(settings, "repo", "[github]");
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) {
    throw new Error('[github]: write repo like "owner/name".');
  }
  const bot =
    settings.bot === undefined
      ? "renovate[bot]"
      : text(settings, "bot", "[github]");
  return { repo, bot };
}

function parseMachine(entry: Table, position: number): MachineConfig {
  const name = text(entry, "name", `Machine ${position}`);
  const system = text(entry, "system", name);
  if (system !== "debian" && system !== "truenas") {
    throw new Error(`${name}: system must be "debian" or "truenas".`);
  }

  const id = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  if (id === "") {
    throw new Error(`${name}: the name needs a letter from a to z or a digit.`);
  }

  const machine: MachineConfig = {
    id,
    name,
    system,
    komodoServer: text(entry, "komodo_server", name),
  };
  if (system === "truenas") {
    machine.truenas = parseTrueNas(entry.truenas, name);
  } else if (entry.truenas !== undefined) {
    throw new Error(
      `${name}: only a TrueNAS machine can have truenas settings.`,
    );
  }
  return machine;
}

function parseTrueNas(value: unknown, name: string): MachineConfig["truenas"] {
  if (typeof value !== "object" || value === null) {
    throw new Error(`${name}: the [machine.truenas] settings are missing.`);
  }
  const settings = value as Table;
  const url = text(settings, "url", name);
  if (!URL.canParse(url) || new URL(url).protocol !== "https:") {
    throw new Error(`${name}: the TrueNAS url must start with https://.`);
  }
  const username =
    settings.username === undefined
      ? "snakeden"
      : text(settings, "username", name);
  if (settings.certificate_sha256 === undefined) return { url, username };

  const certificateSha256 = text(settings, "certificate_sha256", name);
  if (!fingerprint.test(certificateSha256)) {
    throw new Error(
      `${name}: certificate_sha256 must be 32 pairs of hex digits separated by colons.`,
    );
  }
  return {
    url,
    username,
    certificateSha256: certificateSha256.toUpperCase(),
  };
}

function text(table: Table, key: string, owner: string): string {
  const value = table[key];
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${owner}: ${key} is missing.`);
  }
  return value.trim();
}
