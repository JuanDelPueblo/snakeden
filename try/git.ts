import { $ } from "bun";
import { shelfFile, pushShelfImage, serveRepo, startKomodo, stopKomodo, until } from "../scripts/test-komodo.ts";
import { startDen } from "../src/core/den.ts";
import { openTestDatabase } from "../src/core/test-database.ts";
import { appsApi } from "../src/features/apps/api.ts";
import { settingsApi } from "../src/features/apps/settings-api.ts";
import { fakeGithub, token } from "../src/drivers/github/fake-github.ts";
import { githubDriver } from "../src/drivers/github/index.ts";
import { komodoDriver } from "../src/drivers/komodo/index.ts";

const machines = [{ id: "home-server", name: "Home server", komodoServer: "home" }];
const repo = { name: "home/apps", provider: "git" };
const names = ["twins", "revert", "force", "both", "token"];
const pathOf = (n: string) => `${n}/compose.yaml`;
const file = (n: string, version = "1.0", more = "") =>
  shelfFile(version).replace("name: dentest-shelf", `name: dentest-${n}`) + more;
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a);

const komodo = await startKomodo();
const base: Record<string, string> = Object.fromEntries(names.map((n) => [pathOf(n), file(n)]));
const twins = (v: string) => file("twins", v, "    deploy: { replicas: 2 }\n");
base[pathOf("twins")] = twins("1.0");
base["other.txt"] = "";
const github = await fakeGithub(repo.name, base, (folder) => serveRepo(folder, "apps"));
const stop = new AbortController();
try {
  await pushShelfImage("1.0");
  await pushShelfImage("2.0");
  for (const n of names) {
    await komodo.client.write("CreateStack", { name: n, config: { git_provider: "git", git_https: false, repo: repo.name, server_id: "home", run_directory: n, project_name: `dentest-${n}` } });
    await komodo.client.execute_and_poll("DeployStack", { stack: n });
  }
  const database = openTestDatabase();
  const den = startDen({ machines, database, drivers: [
    komodoDriver({ ...komodo, machines, repo }),
    githubDriver({ repo: repo.name, token, bot: "renovate[bot]", database, api: github.api }, 50),
  ] }, stop.signal);
  const routes = { ...settingsApi(den), ...appsApi(den) } as any;
  const app = (n: string) => den.state.read().apps.find(({ id }) => id === `home-server/${n}`)!;
  const post = async (path: string, body: object) => {
    const started = Date.now();
    try {
      const answer = await routes[path].POST(new Request("http://den", { method: "POST", body: JSON.stringify(body) }));
      const { id } = await answer.json();
      const find = () => den.state.read().operations.find((o) => o.id === id)!;
      await until("end", async () => find().status !== "running", 500);
      const { title, status, problem, steps } = find();
      return { title, status, problem, steps: steps.map((s) => s.title), seconds: Math.round((Date.now() - started) / 1000) };
    } catch (e) { return `REFUSED: ${(e as Error).message}`; }
  };
  const save = async (n: string, change: (t: string) => string) => {
    const id = `home-server/${n}`;
    const answer = await routes["/api/apps/settings"].GET(new Request(`http://den?id=${id}`));
    const [f] = (await answer.json()).files;
    return post("/api/apps/settings", { id, files: [{ file: f.file, seen: f.version, text: change(f.text) }], otherChanges: app(n).settingsInGit?.otherChanges?.id });
  };
  const update = (n: string, which = app(n).updates?.[0]) =>
    post("/api/apps/action", { id: `home-server/${n}`, action: "update", update: which && { id: which.id, commit: which.commit }, otherChanges: app(n).otherChanges?.id });
  const show = (n: string) => JSON.stringify({ state: app(n).state, services: app(n).services, updates: app(n).updates, otherChanges: app(n).otherChanges, settingsInGit: app(n).settingsInGit });
  const env = async (n: string) => (await $`docker ps -a --filter name=^dentest-${n}- --format ${"{{.Names}} {{.Image}} {{.Status}}"}`.text()).trim();
  await until("apps", async () => names.every((n) => app(n)?.settingsInGit), 60);
  const parts = process.argv.slice(2);
  const wants = (p: string) => parts.length === 0 || parts.includes(p);

  if (wants("revert")) {
    log("== revert");
    log(await save("revert", (t) => `${t}    ports: ["127.0.0.1:29120:80"]\n`));
    log(show("revert"));
    await github.push("main", { [pathOf("revert")]: file("revert") });
    await Bun.sleep(8000);
    await den.state.find("apps", "home-server/revert")!.driver.checkFiles("home-server/revert");
    await Bun.sleep(3000);
    log("after revert in Git", show("revert"));
    log(await update("revert"));
    log("ports in Git:", (await github.file(pathOf("revert"))).includes("29120"), await env("revert"));
  }
  if (wants("both")) {
    log("== both");
    await github.propose(4, { files: { [pathOf("both")]: file("both", "9.0") }, onto: "main" });
    // Look at GitHub now, as after every try to accept something.
    const driver = den.state.findFiles(app("both"))!.driver;
    await driver.acceptUpdate({ id: `${repo.name}#0`, commit: "", files: [] }, { step() {} }).catch(() => {});
    await until("pr", async () => Boolean(app("both").updates), 60);
    log(show("both"));
    log(await update("both"));
    await pushShelfImage("9.0");
    await Bun.sleep(6000);
    log("after failed update", show("both"));
    log(await save("both", (t) => `${t}    environment: { A: b }\n`));
    log(await env("both"));
  }
  if (wants("twins")) {
    log("== twins");
    log(show("twins"));
    await github.propose(5, { files: { [pathOf("twins")]: twins("2.0") } });
    const driver = den.state.findFiles(app("twins"))!.driver;
    await driver.acceptUpdate({ id: `${repo.name}#0`, commit: "", files: [] }, { step() {} }).catch(() => {});
    await until("pr", async () => Boolean(app("twins").updates), 60);
    log(await update("twins"));
    log(show("twins"));
    log(await env("twins"));
    const { info } = await komodo.client.read("GetStack", { stack: "twins" });
    log("latest_services", JSON.stringify(info?.latest_services));
  }
  if (wants("token")) {
    log("== token");
    log(await save("token", (t) => `${t}    ports: ["127.0.0.1:29120:80"]\n    environment: { A: b }\n`));
    await github.push("main", { "other.txt": "something else" });
    github.intercept(() => Promise.resolve(Response.json({ message: "Bad credentials" }, { status: 401 })));
    await Bun.sleep(6000);
    log(await update("token"));
    github.intercept(() => undefined);
  }
  if (wants("force")) {
    log("== force");
    log(await save("force", (t) => `${t}    ports: ["127.0.0.1:29120:80"]\n`));
    await github.dropCommit();
    await github.push("main", { "other.txt": "history replaced" });
    await Bun.sleep(8000);
    log("after force push", show("force"));
    log(await update("force"));
    log("still", show("force"));
    log("plain update", await post("/api/apps/action", { id: "home-server/force", action: "update" }));
  }
} catch (e) { console.error(e); } finally {
  stop.abort();
  await github.stop();
  await stopKomodo();
  process.exit(0);
}
