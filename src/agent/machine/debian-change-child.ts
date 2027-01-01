import { debianChanger } from "./debian-change.ts";
import { createForeignFirewall } from "../apps/foreign-firewall.ts";
import { debianUpdater } from "../debian-updates.ts";
import { VmCopies } from "../backups/vm-copies.ts";
import { run } from "../run.ts";
import { dataFolder } from "../store.ts";
import { readFileSync } from "node:fs";
import { createMachineSettings } from "./settings.ts";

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
const settings = createMachineSettings({
  readConfig: async () => ({
    toml: readFileSync(value, "utf8"),
    secrets: JSON.parse(process.env.SECRETS ?? "{}"),
  }),
  // The den of a test is something that answers at an address, such as the router.
  reachDen: async () => {
    const { DEN } = process.env;
    if (!DEN) return true;
    const answer = await run(["ping", "-c", "1", "-W", "2", DEN]);
    return answer.code === 0;
  },
  ...(process.env.PATIENCE_MS && {
    patienceMs: Number(process.env.PATIENCE_MS),
  }),
  debian: { changer },
});
const updater = debianUpdater({ run, changer });
const copies = new VmCopies(run);
const step = (title: string) => console.error(`- ${title}`);

const commands: Record<string, () => Promise<unknown>> = {
  look: () => settings.look(),
  apply: async () => await settings.apply((await settings.look()).id, step),
  state: () => settings.state(),
  /** What the agent does at its start, and then every few minutes. */
  care: async () => {
    const started = await settings.recover(step);
    await settings.tend();
    return started;
  },
  systems: async () => (await updater.previous()) ?? {},
  "go-back": () => updater.goBack(value, step),
  /** The disk of a VM to another pool, and back under a new name. Both take JSON. */
  "copy-vm": async () => {
    const backup = JSON.parse(value);
    await copies.copy(backup, step);
    return (await copies.list(backup))[0];
  },
  "restore-vm": () => {
    const { backup, restored } = JSON.parse(value);
    return copies.restore(backup, restored, step);
  },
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
