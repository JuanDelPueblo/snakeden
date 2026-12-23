/**
 * The part of the agent that makes a machine what its machine.toml says, as a program for the proof in
 * prove-machine.sh. The real agent gets the file from Git and asks the den whether it still answers.
 *
 *   machine look|apply|recover|repair|tend|state [ROUTER]
 *
 * It reads machine.toml and secrets.env in /root/config.
 */
import { readFileSync } from "node:fs";
import { createMachineSettings } from "../../src/agent/machine/settings.ts";
import { run } from "../../src/agent/run.ts";

const [command = "look", router = "10.0.2.2"] = process.argv.slice(2);
const read = (name: string) => readFileSync(`/root/config/${name}`, "utf8");

const settings = createMachineSettings({
  readConfig: async () => ({
    toml: read("machine.toml"),
    secrets: Object.fromEntries(
      read("secrets.env")
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const at = line.indexOf("=");
          return [line.slice(0, at), line.slice(at + 1)];
        }),
    ),
  }),
  reachDen: async () =>
    (await run(["ping", "-c", "1", "-W", "2", router])).code === 0,
  patienceMs: 30_000,
});
const step = (text: string) => console.error(`  ${text}`);

const actions: Record<string, () => Promise<unknown>> = {
  look: () => settings.look(),
  apply: async () => settings.apply((await settings.look()).id, step),
  recover: () => settings.recover(step),
  repair: () => settings.repair(step),
  tend: () => settings.tend(),
  state: () => settings.state(),
};
const action = actions[command];
if (!action) throw new Error(`There is no command ${command}`);
console.log(JSON.stringify(await action(), null, 2));
process.exit(0);
