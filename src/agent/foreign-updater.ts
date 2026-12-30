import { statSync } from "node:fs";
import { join } from "node:path";
import { AgentProblem, type SystemUpdater } from "./system.ts";

/** For a machine whose own system looks after its updates. It only says when that needs a restart. */
export function foreignUpdater(root = "/"): SystemUpdater {
  const refuse = async (): Promise<never> => {
    throw new AgentProblem(
      "SnakeDen doesn't update the system of this machine. Its own system does that.",
    );
  };
  return {
    findUpdates: async () => ({}),
    triedAt: () => undefined,
    lostDownload: async () => undefined,
    previous: async () => undefined,
    /** The automatic updates of Debian make this file. */
    async restartNeededSince() {
      const file = join(root, "run/reboot-required");
      return statSync(file, { throwIfNoEntry: false })?.mtime.toISOString();
    },
    download: refuse,
    install: refuse,
    goBack: refuse,
    switchTo: refuse,
    resume: refuse,
  };
}
