import { test } from "bun:test";
import { openTestDatabase } from "../src/core/test-database.ts";
import { fakeGithub, token } from "../src/drivers/github/fake-github.ts";
import { githubDriver } from "../src/drivers/github/index.ts";
const repo = "Example/homelab", path = "a/compose.yaml", file = `example/homelab@main:${path}`;
const text = (v: string, m = "") => `services:\n  app:\n    image: x:${v}\n    init: true\n    restart: always\n    user: "1"\n${m}`;
test("x", async () => {
  const github = await fakeGithub(repo, { [path]: text("1") });
  const database = openTestDatabase();
  const driver = githubDriver({ repo, token, bot: "renovate[bot]", database, api: github.api }, 5);
  let updates: any[] = []; let conn: any;
  const stop = new AbortController();
  const done = driver.run((u) => { updates = u.updates ?? updates; conn = u.connection ?? conn; }, stop.signal);
  const [f] = await driver.readFiles([file]);
  const id = await driver.saveSettings({ files: [{ file, seen: f!.version, text: text("2", "    environment: { A: b }\n") }], message: "m", images: { app: "x:2" }, replaces: "1234567" }, { step() {} });
  // Someone takes it back or puts the next version into Git, and more than the settling time goes by.
  await github.push("main", { [path]: text("3") });
  database.query("UPDATE accepted_updates SET merged_at = ?").run(Date.now() - 60 * 60_000);
  for (let i = 0; i < 2; i++) { await driver.acceptUpdate({ id: `${repo}#0`, commit: "", files: [] }, { step() {} }).catch(() => {}); await Bun.sleep(400); }
  console.log("connection", conn, "still waiting:", updates.map(({ id, images, accepted }) => ({ id, images, accepted })), "findIn(main)", await driver.findSettings(id, await github.push("main", { b: "1" })));
  // The limit.
  github.intercept(() => Promise.resolve(Response.json({ message: "API rate limit exceeded" }, { status: 403, headers: { "x-ratelimit-remaining": "0" } })));
  console.log("read:", await driver.readFiles([file]).catch((e) => e.message));
  stop.abort(); await done; await github.stop();
});
