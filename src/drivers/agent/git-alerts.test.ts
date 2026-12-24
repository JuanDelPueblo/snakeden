import { expect, test } from "bun:test";
import type { AppsState, Mistake, RepoMistake } from "../../agent/protocol.ts";
import { alertsOf } from "./alerts.ts";
import type { Place } from "./apps.ts";
import { reportOf } from "./fake-agent.ts";
import { aboutGit, mistakesOf, notesOf } from "./git-alerts.ts";

const place: Place = {
  machine: { id: "home", name: "Home server" },
  ...{ repo: "sam/config", hasDen: true },
};
const commit = "a".repeat(40);
const mistake = (file: string, more: Partial<Mistake> = {}): Mistake => ({
  ...{ file, text: "Something is wrong." },
  ...more,
});
/** What the machine says when Git has changes for these apps, with the mistakes in them. */
const stateOf = (
  apps: Record<string, Mistake[]>,
  mistakes: RepoMistake[] = [],
  keyInGit: AppsState["keyInGit"] = "yes",
): AppsState => ({
  ...{ now: "2026-01-01T00:00:00.000Z", nextRuns: [], mistakes, keyInGit },
  apps: Object.entries(apps).map(([id, own]) => ({
    ...{ id, state: "running", services: [], snapshots: [], history: [] },
    about: { name: id, links: [], updates: "ask", jobs: [] },
    changes: {
      ...{ id: "c", commit, folder: "after", files: [], images: [] },
      ...{ problems: own.map(({ text }) => text), mistakes: own },
    },
  })),
});
const titles = (state: AppsState) =>
  aboutGit(place, state).map(({ title }) => title);

test("an app that is refused has one alert, with the file and the line", () => {
  const one = stateOf({
    wiki: [mistake("home/wiki/compose.yaml", { line: 12 })],
    fine: [],
  });
  expect(aboutGit(place, one)).toEqual([
    {
      ...{ key: "git/wiki", level: "warning", appId: "home/wiki" },
      title: "compose.yaml of wiki has a mistake in line 12",
    },
  ]);
  const three = Array(3).fill(mistake("home/wiki/compose.yaml"));
  expect(titles(stateOf({ wiki: three }))).toEqual([
    "Git has 3 mistakes for wiki",
  ]);
  expect(
    titles(
      stateOf({}, [
        mistake("home/machine.toml", { line: 4, ...{ stopsMachine: true } }),
      ]),
    ),
  ).toEqual(["machine.toml of Home server has a mistake in line 4"]);
});

test("each mistake leads to where it can be corrected", () => {
  const linkTo = (one: Mistake) =>
    mistakesOf(place, stateOf({ wiki: [one] }).apps[0]!, {
      keyInGit: "yes",
    })[0]!.url;
  const start = "https://github.com/sam/config";
  expect(linkTo(mistake("home/wiki/compose.yaml", { line: 5 }))).toBe(
    `${start}/blob/main/home/wiki/compose.yaml#L5`,
  );
  expect(linkTo(mistake("home/wiki/secrets/password"))).toBe(
    `${start}/blob/main/home/wiki/secrets/password`,
  );
  expect(linkTo(mistake("home/wiki", { kind: "folder" }))).toBe(
    `${start}/tree/main/home/wiki`,
  );
  const missing = mistake("home/wiki/secrets.env", { kind: "missing" });
  expect(linkTo(missing)).toBe(`${start}/tree/main/home/wiki`);
  expect(titles(stateOf({ wiki: [missing] }))).toEqual([
    "secrets.env of wiki is missing in Git",
  ]);
  expect(
    titles(stateOf({ wiki: [mistake("home/wiki", { kind: "folder" })] })),
  ).toEqual(["The folder of wiki in Git has a mistake"]);
});

test("one cause is one alert", () => {
  // The login app can't be read, and everything behind it misses its middleware.
  const follows = mistake("home/x/traefik.yaml", { cause: "other-file" });
  const apps = Object.fromEntries(
    Array.from({ length: 22 }, (_, i) => [`app-${i}`, [follows]]),
  );
  const login = [mistake("home/login/traefik.yaml", { line: 2 })];
  expect(titles(stateOf({ ...apps, login }))).toEqual([
    "traefik.yaml of login has a mistake in line 2",
  ]);
  const many = Object.fromEntries(
    Object.keys(apps).map((id) => [id, [mistake(`home/${id}/compose.yaml`)]]),
  );
  expect(aboutGit(place, stateOf(many))).toEqual([
    {
      ...{ key: "git/many", level: "warning", isAboutGit: true },
      title: "22 apps for Home server have mistakes in Git",
    },
  ]);
});

test("without the key of the machine in Git, only secrets that everybody can read are worth an alert", () => {
  const apps = {
    wiki: [mistake("home/wiki/secrets.env", { cause: "key" })],
    films: [mistake("home/films/secrets.env")],
  };
  expect(titles(stateOf(apps, [], "no"))).toEqual([
    "secrets.env of films has a mistake",
  ]);
  expect(titles(stateOf(apps, [], "yes"))).toHaveLength(2);
});

test("everything else is a note, unless another page says it", () => {
  const notes = [
    mistake("home/films", { kind: "folder" }),
    mistake("home/wiki/compose.yaml", { line: 1 }),
    mistake("home/old/compose.yaml", { line: 7 }),
    mistake("home/backup.env", { kind: "missing" }),
    mistake(".sops.yaml", { line: 3 }),
    mistake("home/old/traefik.yaml", { cause: "other-file" }),
  ];
  const apps = { wiki: [mistake("home/wiki/compose.yaml", { line: 1 })] };
  const state = stateOf(apps, notes);
  expect(titles(state)).toHaveLength(1);
  expect(notesOf(place, state)).toEqual([
    "films: Something is wrong.",
    "old/compose.yaml, line 7: Something is wrong.",
    "backup.env: Something is wrong.",
    ".sops.yaml, line 3: Something is wrong.",
  ]);
  expect(notesOf(place, stateOf(apps, notes, "no"))).toHaveLength(3);
});

test("mistakes never take the place of other alerts", () => {
  const find = alertsOf("agent:home", place.machine);
  const disks = Array.from({ length: 20 }, (_, i) => ({
    ...{ id: `disk-${i}`, name: `sd${i}`, sizeBytes: 4e12 },
    ...{ kind: "hdd" as const, temperatureC: 60 },
    condition: "healthy" as const,
  }));
  const inGit = aboutGit(
    place,
    stateOf({ wiki: [mistake("home/wiki/compose.yaml")] }),
  );
  const report = reportOf({ disks });
  const all = find(report, [], false, [], undefined, undefined, inGit);
  expect(all.filter(({ diskId }) => diskId)).toHaveLength(20);
  expect(all.at(-1)).toMatchObject({ id: "agent:home/git/wiki" });
});
