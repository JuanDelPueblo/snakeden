import { debianSettings } from "./debian.ts";
import { debianChanger } from "./debian-change.ts";
import { createForeignFirewall } from "../apps/foreign-firewall.ts";
import { debianUpdater } from "../debian-updates.ts";
import { run } from "../run.ts";
import { dataFolder } from "../store.ts";
import { readFileSync } from "node:fs";

// What the agent does with a Debian, one step at a time. Only src/debian-changes.hosts.test.ts runs this,
// on a machine that is thrown away afterwards.

const [command, value = ""] = process.argv.slice(2);
const { SSH_PORT } = process.env;
const changer = debianChanger({
  // A wrong one locks out everybody, as a mistake in the rules would.
  ...(SSH_PORT && { sshPorts: () => [Number(SSH_PORT)] }),
  trialSeconds: Number(process.env.TRIAL_SECONDS ?? 300),
  lockPatienceMs: Number(process.env.LOCK_MS ?? 600_000),
});
const settings = debianSettings({
  readConfig: async () => ({ toml: readFileSync(value, "utf8") }),
  changer,
});
const updater = debianUpdater({ run, changer });
const step = (title: string) => console.error(`- ${title}`);

const commands: Record<string, () => Promise<unknown>> = {
  look: () => settings.look(),
  apply: async () => await settings.apply((await settings.look()).id, step),
  trial: async () => changer.trial() ?? {},
  keep: () => changer.keep(),
  recover: () => changer.recover(),
  updates: () => updater.findUpdates(true),
  async upgrade() {
    const { debian, problem } = await updater.findUpdates(true);
    if (!debian) throw new Error(problem);
    await updater.install(debian.id, step);
  },
  "restart-needed": async () => (await updater.restartNeededSince()) ?? {},
  restart: () => changer.restart(),
  /** The openings and closings of an app, as JSON. */
  allow: () => {
    const { app, ...rights } = JSON.parse(value);
    return changer
      .aroundApps(createForeignFirewall(run, dataFolder))
      .allow(app, rights);
  },
};
try {
  console.log(JSON.stringify((await commands[command!]!()) ?? {}));
} catch (error) {
  console.log(JSON.stringify({ error: (error as Error).message }));
  process.exitCode = 1;
}
