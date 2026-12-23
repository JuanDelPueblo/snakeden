import { expect, test } from "bun:test";
import { keepsRunning } from "./keeps-running.ts";

const app = { automations: { timeZone: "UTC" }, settingsInGit: {} };
const job = '[[job]]\nname = "Scan"\nservice = "web"\ncommand = "true"\n';
const added = { path: "home/wiki/app.toml", before: "", after: job };

test("only new automations leave the app alone", () => {
  expect(keepsRunning(app, [added], [])).toBe(true);
  expect(keepsRunning(app, [], [])).toBe(false);
  expect(keepsRunning(app, [added], ["PASSWORD"])).toBe(false);
  const config = { path: "home/wiki/wiki.conf", before: "a", after: "b" };
  expect(keepsRunning(app, [added, config], [])).toBe(false);
  const name = { ...added, after: `name = "Wiki"\n${job}` };
  expect(keepsRunning(app, [name], [])).toBe(false);
  // Its machine has an older version, or something else comes along.
  const { automations: _, ...old } = app;
  expect(keepsRunning(old, [added], [])).toBe(false);
  const otherChanges = { id: "a", files: [] };
  const waiting = { ...app, settingsInGit: { otherChanges } };
  expect(keepsRunning(waiting, [added], [])).toBe(false);
});
