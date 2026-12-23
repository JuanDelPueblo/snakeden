import type { Database } from "bun:sqlite";
import { readTokenPage, writeTokenPage } from "../../config/github-token.ts";
import {
  type ConnectionDetails,
  type NewToken,
  Problem,
} from "../../core/drivers.ts";
import { withoutGithub } from "../github/connection.ts";
import { topicSettings } from "../ntfy/connection.ts";
import type { SampleKind } from "../../core/settings.ts";
import type { Wait } from "./index.ts";

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;
const inDays = (days: number) =>
  new Date(Date.now() + days * day).toISOString();

const repo = "example/homelab";
/** One that begins like this is refused, so that this can be tried too. */
const isWrong = (token: string) => token.startsWith("wrong");

export const sampleTokens = () =>
  ["GITHUB_TOKEN", "GITHUB_MACHINES_TOKEN"].map((name) => ({
    ...{ name, endsAt: inDays(200) },
  }));

async function tryTokens(wait: Wait, service: string, tokens: NewToken[]) {
  await wait(900);
  const wrong = tokens.find(({ value }) => isWrong(value));
  if (!wrong) return { toSave: tokens, installed() {} };
  throw new Problem(
    `${service} doesn't accept this ${wrong.name}. Copy it again, or create a new one.`,
    422,
  );
}

export const githubSample = (wait: Wait): ConnectionDetails => ({
  without: withoutGithub,
  link: { label: "Open GitHub", url: `https://github.com/${repo}` },
  read: async () => ({
    facts: [
      { name: "Repository", value: repo },
      { name: "Account", value: "example" },
      { name: "Requests left", value: "4,871 of 5,000 this hour" },
    ],
    tokens: [
      {
        ...{ name: "GITHUB_TOKEN", endsAt: inDays(200) },
        about: "Reads and changes the repository",
        newAt: { label: "Create token", url: writeTokenPage(repo) },
      },
      {
        ...{ name: "GITHUB_MACHINES_TOKEN", endsAt: inDays(200) },
        about: "Lets your machines read the repository",
        newAt: { label: "Create token", url: readTokenPage(repo) },
      },
    ],
  }),
  test: () => wait(400),
  tryTokens: (tokens) => tryTokens(wait, "GitHub", tokens),
});

export const ntfySample = (
  wait: Wait,
  topics: () => string[],
): ConnectionDetails => ({
  without: "No messages from your apps. ntfy keeps them for some hours.",
  link: { label: "Open ntfy", url: "https://ntfy.example.com" },
  settings: topicSettings,
  read: async () => ({
    facts: [
      { name: "Address", value: "ntfy.example.com" },
      { name: "User", value: "den" },
      { name: "Topics", value: topics().join(", ") || "None" },
    ],
    tokens: [
      {
        ...{ name: "NTFY_TOKEN", about: "Reads the topics" },
        newAt: {
          label: "Create token",
          url: "https://ntfy.example.com/account",
        },
      },
    ],
  }),
  test: () => wait(300),
  tryTokens: (tokens) => tryTokens(wait, "ntfy", tokens),
});

export const machineSample = (
  wait: Wait,
  { name, isOffline }: { name: string; isOffline: () => boolean },
): ConnectionDetails => ({
  without: "Only the last known state, and no changes from here.",
  read: async () => ({
    facts: [
      { name: "SnakeDen's program", value: "Version 131" },
      {
        ...{ name: "Read the repository", isDate: true },
        value: new Date(Date.now() - 3 * minute).toISOString(),
      },
    ],
    tokens: [],
  }),
  async test() {
    await wait(200);
    if (!isOffline()) return;
    throw new Problem(
      `${name} doesn't answer. Make sure that it's on, and try again.`,
      503,
    );
  },
});

/** Gives the connections of a new pretend homelab a few days, with an outage here and there. */
export function writeConnections(database: Database, kind: SampleKind): void {
  const { known } = database
    .query<{ known: number }, []>("SELECT count(*) AS known FROM den_runs")
    .get()!;
  if (known > 0) return;
  const now = Date.now();
  const start = now - 3 * day;
  const run = database.query("INSERT INTO den_runs VALUES (?, ?)");
  // It was off for a moment, for an update.
  const pause = now - 15 * hour;
  run.run(start, pause);
  run.run(pause + 40 * minute, now);
  const insert = database.query(
    "INSERT INTO connection_states VALUES (?, ?, ?, ?, ?)",
  );
  type Outage = [from: number, to: number, problem: string];
  const outages: Record<string, Outage | undefined> = {
    github: [
      now - 20 * hour,
      now - 20 * hour + 4 * minute,
      "GitHub doesn't answer.",
    ],
    ntfy: [
      now - 6 * hour,
      now - 6 * hour + 70 * minute,
      "ntfy doesn't answer.",
    ],
    "machine/home-server": undefined,
    "machine/cloud-server": undefined,
    "machine/backup-server": undefined,
    "machine/garage-server": undefined,
    "machine/workshop-server":
      kind === "homelab"
        ? [now - 26 * hour, now, "Workshop server doesn't answer."]
        : undefined,
    "backups/home-server/Google Drive": undefined,
    "home-den": undefined,
  };
  for (const [connection, outage] of Object.entries(outages)) {
    const [from, to, problem] = outage ?? [now, now, ""];
    const rows = [start, pause + 40 * minute, from, to]
      .filter((at) => at < now)
      .toSorted((a, b) => a - b);
    for (const at of rows) {
      const works = at < from || at >= to;
      const since = at < from ? start : works ? to : from;
      const words = works ? null : problem;
      insert.run(connection, at, Number(works), words, since);
    }
  }
  const tell = database.query(
    "INSERT INTO connection_events (connection, at, text, kind) VALUES (?, ?, ?, ?)",
  );
  tell.run(
    "github",
    now - 28 * hour,
    'Saved "Change the settings of Immich"',
    "saved",
  );
  tell.run(
    "github",
    now - 9 * hour,
    'Saved "Update Forgejo to 13.0.4"',
    "saved",
  );
  tell.run("ntfy", now - 5 * hour, "Message on cameras", null);
}
