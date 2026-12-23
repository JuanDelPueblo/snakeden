import { expect, test } from "bun:test";
import { filesIn } from "./files.ts";
import { planApp } from "./plan.ts";
import { goodRepo } from "./test-repo.ts";

const repo = goodRepo();
const plan = (app: string, changes: Record<string, string> = {}) =>
  planApp({
    app,
    machine: "home",
    files: new Map([
      ...filesIn(repo, `home/${app}`),
      ...Object.entries(changes),
    ]),
    machineToml: repo.get("home/machine.toml"),
    sopsYaml: repo.get(".sops.yaml"),
  });

test("a plan has all that a machine needs to know", () => {
  expect(plan("photos")).toMatchObject({
    about: {
      name: "Photos",
      updates: "auto",
      jobs: [{ name: "Clean up", service: "clean", schedule: "0 4 * * *" }],
    },
    problems: [],
    needs: ["/mnt/tank"],
    addresses: [{ host: "photos.example.com", path: "/" }],
    secretOwners: { "push.json": { user: 1000, group: 1000 } },
  });
  expect(plan("traefik").ports).toEqual([
    { from: 80, to: 80, protocol: "tcp" },
    { from: 443, to: 443, protocol: "tcp" },
  ]);
});

test("the list in machine.toml counts", () => {
  expect(plan("watcher").problems).toEqual([]);
  const files = filesIn(repo, "home/watcher");
  const { problems } = planApp({ app: "watcher", machine: "home", files });
  expect(problems).toHaveLength(1);
  expect(problems[0]).toStartWith(
    "compose.yaml, line 5: Whoever controls Docker controls the machine.",
  );
});

test("problems are errors only", () => {
  const settings = repo.get("home/photos/app.toml")!;
  expect(
    plan("photos", { "app.toml": `update = "auto"\n${settings}` }).problems,
  ).toHaveLength(1);
  // Nothing uses the old value, which is only a warning.
  const compose = repo
    .get("home/photos/compose.yaml")!
    .replaceAll("${DB_PASSWORD}", "x");
  expect(plan("photos", { "compose.yaml": compose }).problems).toEqual([]);
});
