import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Run } from "../run.ts";
import { writeSafely } from "../store.ts";
import { Queue } from "./queue.ts";
import type { Plan } from "../../config/plan.ts";
import { AppProblem } from "./types.ts";

/** Opens ports for apps. Everything else stays closed from outside of Tailscale. */
export interface Firewall {
  /** Opens exactly these ports for the app, and closes its others. */
  open(app: string, ports: Plan["ports"]): Promise<void>;
}

/** The firewall of the system image, which reads a file for each app. */
export function createFirewall(
  run: Run,
  folder = "/etc/snakeden/firewall.d",
  /** As in `MachineSettingsOptions.firewallChanges`. */
  changes = new Queue(),
): Firewall {
  return {
    open: (app, ports) =>
      changes.run(async () => {
        const path = join(folder, `${app}.nft`);
        const rules = ports.map(({ from, to, protocol }) => {
          const port = from === to ? from : `${from}-${to}`;
          return `add rule inet snakeden allowed ${protocol} dport ${port} accept\n`;
        });
        const before = existsSync(path) ? readFileSync(path, "utf8") : "";
        if (rules.join("") === before) return;
        const write = (text: string) =>
          text ? writeSafely(path, text, 0o644) : rmSync(path, { force: true });
        write(rules.join(""));
        const { code } = await run([
          ...["systemctl", "reload", "snakeden-firewall.service"],
        ]);
        if (code !== 0) {
          // The file must not say something that the firewall doesn't do.
          write(before);
          throw new AppProblem(
            "The firewall of this machine doesn't take the ports of this app.",
          );
        }
      }),
  };
}
