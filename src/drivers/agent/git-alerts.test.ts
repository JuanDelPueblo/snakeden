import { expect, test } from "bun:test";
import type { AppsState } from "../../agent/protocol.ts";
import type { Place } from "./apps.ts";
import { aboutGit } from "./git-alerts.ts";

const place: Place = {
  machine: { id: "home", name: "Home server" },
  ...{ repo: "sam/config", hasDen: true },
};
type Mistake = NonNullable<AppsState["mistakes"]>[number];
const about = (mistakes: Mistake[], keyInGit: AppsState["keyInGit"] = "yes") =>
  aboutGit(place, {
    ...{ now: "2026-01-01T00:00:00.000Z", nextRuns: [], mistakes, keyInGit },
    apps: [
      {
        ...{ id: "wiki", state: "running", services: [] },
        about: { name: "Wiki", links: [], updates: "ask", jobs: [] },
        ...{ snapshots: [], history: [] },
      },
    ],
  });
const mistake = (file: string, line?: number): Mistake => ({
  ...{ file, text: "Something is wrong." },
  ...(line !== undefined && { line }),
});

test("one mistake is named with its file and line, and leads there", () => {
  expect(about([mistake("home/wiki/compose.yaml", 12)])).toEqual([
    {
      ...{ key: "git/wiki", level: "warning", appId: "home/wiki" },
      title: "compose.yaml of Wiki has a mistake in line 12",
      text: "Something is wrong.",
      link: {
        label: "Open on GitHub",
        url: "https://github.com/sam/config/blob/main/home/wiki/compose.yaml#L12",
      },
    },
  ]);
  const titles = (file: string, line?: number) =>
    about([mistake(file, line)]).map(({ title }) => title);
  expect(titles("home/machine.toml", 4)).toEqual([
    "machine.toml of Home server has a mistake in line 4",
  ]);
  expect(titles("home/films")).toEqual([
    "The folder films of Home server has a mistake",
  ]);
  expect(titles(".sops.yaml", 1)).toEqual(["Home server can't use .sops.yaml"]);
});

test("several mistakes of one app are one alert", () => {
  const all = Array.from({ length: 7 }, (_, i) =>
    mistake("home/wiki/compose.yaml", i + 1),
  );
  const [found, machine] = about([...all, mistake("home/machine.toml", 2)]);
  expect(found!.title).toBe("Git has 7 mistakes for Wiki");
  expect(found!.text!.split("\n")).toEqual([
    ...[1, 2, 3, 4, 5].map(
      (line) => `compose.yaml, line ${line}: Something is wrong.`,
    ),
    "And 2 more.",
  ]);
  expect(machine).toMatchObject({ key: "git" });
  expect(machine!.appId).toBeUndefined();
});

test("secrets don't count while Git doesn't have the key of the machine", () => {
  const all = [
    ...["home/wiki/secrets.env", "home/wiki/secrets/push.json"],
    ...["home/secrets.env", "home/backup.env", "home/backup/rclone.conf"],
    ".sops.yaml",
  ].map((file) => mistake(file));
  expect(about(all, "no")).toEqual([]);
  expect(about(all, "other")).toEqual([]);
  expect(about(all)).toHaveLength(2);
  expect(about([mistake(".sops.yaml", 3)], "no")).toHaveLength(1);
});
