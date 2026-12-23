/**
 * Parts of the agent as a program for the proofs, through agent.sh. The real agent gets machine.toml from
 * Git and asks the den whether it still answers.
 *
 *   machine look|apply|recover|repair|tend|state [ROUTER]
 *   machine save VM | undo VM STATE | delete VM [DISK] | console VM
 *   machine updates | usage
 *
 * It reads machine.toml and secrets.env in /root/config.
 */
import { readFileSync } from "node:fs";
import { bootcUpdater } from "../../src/agent/bootc.ts";
import { connectDocker } from "../../src/agent/docker/docker.ts";
import { LastLook } from "../../src/agent/last-look.ts";
import { systemPaths } from "../../src/agent/machine/files.ts";
import { createMachineSettings } from "../../src/agent/machine/settings.ts";
import { run } from "../../src/agent/run.ts";
import { UsageReader } from "../../src/agent/usage.ts";
import { VmConsoles } from "../../src/agent/vm-console.ts";

const [command = "look", first = "", second = ""] = process.argv.slice(2);
const router = /^[\d.]+$/.test(first) ? first : "10.0.2.2";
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
  save: () => settings.saveVm(first),
  undo: () => settings.undoVm(first, second, step),
  delete: () => settings.deleteVm(first, second || undefined),
  console: async () => ({ text: await readConsole(first) }),
  updates: readUpdates,
  usage: async () =>
    new UsageReader({
      docker: connectDocker({
        ...{ run, socket: "/var/run/docker.sock", home: "/root", mark: "" },
        ...{ emptyFolder: "/nowhere", builderFolder: "/nowhere" },
      }),
      apps: () => ["notes", "busy"],
      vms: () => ["web"],
      incusSocket: systemPaths.incus,
      firstLookMs: 20_000,
    }).read(),
};

/** What the console shows after somebody has pressed Enter. */
async function readConsole(vm: string): Promise<string> {
  let text = "";
  const consoles = new VmConsoles({
    socket: systemPaths.incus,
    open: (name, size) => settings.openConsole(name, size),
    send(message) {
      if (message.type === "console") text += atob(message.data);
      if (message.type === "console-end") text += message.problem ?? "";
    },
    waitingBytes: () => 0,
  });
  await consoles.start("one", vm, { columns: 80, rows: 24 });
  for (let tries = 0; tries < 60 && !/login: /.test(text); tries++) {
    consoles.input("one", btoa("\r"));
    await Bun.sleep(1000);
  }
  consoles.stop("one");
  return text;
}

/** What the agent knows about the versions of the system. */
async function readUpdates() {
  const look = new LastLook("/var/tmp/updates");
  const updater = bootcUpdater({ look });
  return {
    found: await updater.findUpdates(true),
    previous: await updater.previous(),
    lost: await updater.lostDownload(),
  };
}

const action = actions[command];
if (!action) throw new Error(`There is no command ${command}`);
console.log(JSON.stringify((await action()) ?? {}, null, 2));
process.exit(0);
