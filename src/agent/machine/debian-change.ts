import { existsSync } from "node:fs";
import { join } from "node:path";
import { type Run, run as runProgram } from "../run.ts";
import type { Step } from "../system.ts";
import type { Firewall } from "../apps/firewall.ts";
import {
  Apt,
  type AptOptions,
  changeUpdates,
  hasUpdatesFile,
  removeUpdatesFiles,
} from "./debian-change-apt.ts";
import { changeSystems, systemProgram } from "./debian-keeper.ts";
import {
  leftSshLines,
  loadSsh,
  prepareSsh,
  sshFile,
} from "./debian-change-ssh.ts";
import {
  AppOpenings,
  checkHostRules,
  firewallUnit,
  firewallUnitName,
  hostRules,
  hostRulesFile,
  hostRulesWanted,
  loadHostRules,
  readSshPorts,
  readTailscalePort,
} from "./debian-firewall.ts";
import { Trial, type TrialOptions } from "./debian-trial.ts";
import type { DebianChanger, DebianWant } from "./debian-types.ts";
import {
  debianPaths,
  type Paths,
  putFile,
  removeFile,
  systemPaths,
} from "./files.ts";
import { must } from "./programs.ts";
import { MachineProblem } from "./types.ts";

export type DebianChangeOptions = {
  run?: Run;
  paths?: Partial<Paths>;
  /** Where the homes of the accounts are. */
  root?: string;
  /** Where SSH can be reached now. It's asked each time that the rules of the firewall are made. */
  sshPorts?: () => number[];
  /** How long a change of SSH or the firewall waits for a person. Only tests change it. */
  trialSeconds?: TrialOptions["seconds"];
} & Pick<AptOptions, "lockPatienceMs" | "pauseMs">;

/** What the agent needs besides the changes that a person asks for. */
export type DebianMachine = DebianChanger & {
  /** To call once at the start of the agent, before the apps. */
  recover(): Promise<void>;
  apt: Apt;
  /** For the network, which goes back too unless somebody keeps it. */
  pending: Trial;
  /** Lets in what apps open while the firewall of the machine is closed. */
  aroundApps(firewall: Firewall): Firewall;
};

/**
 * Changes the Debian of this machine, and only what somebody has agreed to. Nothing here starts to work
 * without being called, except that a change of SSH, the firewall or the network goes back when
 * nobody keeps it.
 */
export function debianChanger(
  options: DebianChangeOptions = {},
): DebianMachine {
  const { run = runProgram, root, trialSeconds } = options;
  const paths: Paths = { ...systemPaths, ...debianPaths, ...options.paths };
  const { etc } = paths;
  const sshPorts = options.sshPorts ?? readUsualSshPorts;
  const apt = new Apt({ ...options, run, paths });
  const trial = new Trial({ run, etc, seconds: trialSeconds });
  const apps = new AppOpenings(run, paths);

  const firewallRules = (want: DebianWant): string =>
    want.firewall
      ? hostRules(want, {
          sshPorts: sshPorts(),
          tailscalePort: readTailscalePort(etc),
          etc,
        })
      : "";

  async function changeSsh({ ssh = {} }: DebianWant, titles: string[]) {
    const path = sshFile(etc);
    const isEmpty =
      ssh.passwordLogin === undefined && ssh.rootLogin === undefined;
    if (isEmpty && leftSshLines(etc).length === 0) return;
    const { write } = isEmpty
      ? { write: async () => removeFile(path) }
      : await prepareSsh(ssh, { run, paths, root });
    await trial.change(titles, [path], write, () => loadSsh(run));
  }

  async function changeFirewall(want: DebianWant, titles: string[]) {
    const unit = join(etc, "systemd/system", firewallUnitName);
    const link = join(
      etc,
      "systemd/system/sysinit.target.wants",
      firewallUnitName,
    );
    const files = [hostRulesFile(etc), unit, link];
    const load = () => loadHostRules(run, etc);
    if (!want.firewall) {
      const remove = async () => files.forEach(removeFile);
      await trial.change(titles, files, remove, load);
      return;
    }
    const rules = firewallRules(want);
    await checkHostRules(rules, run, paths);
    const work = async () => {
      apps.write();
      putFile(hostRulesWanted(rules, etc));
      putFile({ path: unit, content: firewallUnit(etc), mode: 0o644 });
      await must(
        run,
        ["systemctl", "daemon-reload"],
        "Couldn't prepare the firewall for the next start.",
      );
      await must(
        run,
        ["systemctl", "enable", "--quiet", firewallUnitName],
        "Couldn't prepare the firewall for the next start.",
      );
    };
    try {
      await trial.change(titles, files, work, load);
    } catch (error) {
      if (!trial.current()) apps.tidy();
      throw error;
    }
  }

  return {
    apt,
    pending: trial,
    async change(topic, want, titles, step) {
      if (topic === "packages") await apt.install(want.packages ?? [], step);
      if (topic === "updates" && want.updates) {
        const { automatic } = want.updates;
        await changeUpdates(automatic, apt, { run, paths }, step);
      } else if (topic === "updates" && hasUpdatesFile(etc)) {
        removeUpdatesFiles(etc);
      }
      if (topic === "updates") await changeSystems(want, run, paths);
      if (topic === "ssh") await changeSsh(want, titles);
      if (topic === "firewall") await changeFirewall(want, titles);
    },
    trial: () => trial.current(),
    async keep() {
      await trial.keep();
      apps.tidy();
    },
    installUpdates: (step: Step) => apt.upgrade(step),
    async restart() {
      if (await apt.isBusy()) {
        throw new MachineProblem(
          "Debian is installing packages now. Restart the machine when that's done.",
        );
      }
      const program = systemProgram(paths);
      if (existsSync(program)) {
        const sentence =
          "The machine stays on, because its next start could fail.";
        await must(run, [program, "may-restart"], sentence);
      }
      await must(run, ["systemctl", "reboot"], "Couldn't restart the machine.");
    },
    firewallRules,
    recover: () => trial.recover(),
    aroundApps: apps.around,
  };
}

function readUsualSshPorts(): number[] {
  const ports = readSshPorts((command) => {
    try {
      const { exitCode, stdout } = Bun.spawnSync(command, {
        env: { ...process.env, LC_ALL: "C" },
        ...{ stdout: "pipe", stderr: "ignore", timeout: 10_000 },
      });
      return exitCode === 0 ? stdout.toString() : undefined;
    } catch {
      return undefined;
    }
  });
  // It's there and off. Somebody who starts it later wants to be let in.
  return ports.length === 0 && existsSync("/usr/sbin/sshd") ? [22] : ports;
}
