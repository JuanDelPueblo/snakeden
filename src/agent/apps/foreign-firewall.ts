import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Closing, Opening } from "../../config/openings.ts";
import type { Run } from "../run.ts";
import { writeSafely } from "../store.ts";
import { type Firewall, visitorsOf } from "./firewall.ts";
import { Queue } from "./queue.ts";
import { AppProblem } from "./types.ts";

const table = "inet snakeden_apps";

/**
 * On its own image, SnakeDen closes every port that nobody has opened. Another system has programs that
 * SnakeDen doesn't know, so this only closes ports of its own apps: those that Docker publishes and that
 * `ports` in app.toml doesn't name. The same app.toml then means the same everywhere.
 */
const base = `# SnakeDen writes this file. Changes made here get lost.
# The first two lines make room for the new rules, also when there were none.
table ${table}
delete table ${table}
table ${table} {
  chain listening {
  }
  chain published {
  }
  # Docker answers some visitors with a program of its own, for example over IPv6.
  chain input {
    type filter hook input priority filter - 10; policy accept;
    ct state established,related accept
    iifname { "lo", "tailscale0", "docker0" } accept
    iifname "br-*" accept
    jump listening
  }
  chain forward {
    type filter hook forward priority filter - 10; policy accept;
    ct state established,related accept
    iifname { "lo", "tailscale0", "docker0" } accept
    iifname "br-*" accept
    ct status dnat jump published
  }
  # Tailscale gives everything that it passes on the address of this machine. That is for the way into other
  # networks. An app must see who visits it, or one that is only for Tailscale would let nobody in.
  chain postrouting {
    type filter hook postrouting priority srcnat - 10; policy accept;
    iifname "tailscale0" ct status dnat meta mark set meta mark & 0xff00ffff
  }
}
`;

/** The file that has all rules. On Debian, a service reads it before Docker starts. */
export const firewallFile = (root: string) => join(root, "firewall.nft");

const isKnown = (one: Closing): one is Opening => !("isRandom" in one);

/** For a system that isn't SnakeDen's, with a file for each app in the folder of the agent. */
export function createForeignFirewall(run: Run, root: string): Firewall {
  const folder = join(root, "firewall");
  const changes = new Queue();
  const pathOf = (app: string) => join(folder, `${app}.nft`);

  async function load(): Promise<void> {
    const files = existsSync(folder) ? readdirSync(folder).sort() : [];
    const rules = files
      .filter((name) => name.endsWith(".nft"))
      .map((name) => readFileSync(join(folder, name), "utf8"));
    writeSafely(firewallFile(root), base + rules.join(""), 0o600);
    const { code, error } = await run(["nft", "--file", firewallFile(root)]);
    if (code !== 0) throw new Error(`nft ended with ${code}: ${error}`);
  }

  return {
    load: () => changes.run(load),
    allow: (app, { closings }) =>
      changes.run(async () => {
        if (!closings.every(isKnown)) {
          throw new AppProblem(
            'Docker would choose a port of this machine and open it to everybody. Write both numbers in the Compose file, such as "8080:80".',
          );
        }
        const rules = closings
          .flatMap((closing) => [
            `add rule ${table} listening ${visitorsOf(closing)} drop\n`,
            `add rule ${table} published ${visitorsOf(closing)} drop\n`,
          ])
          .join("");
        const path = pathOf(app);
        const before = existsSync(path) ? readFileSync(path, "utf8") : "";
        if (rules === before) return;
        const write = (text: string) =>
          text ? writeSafely(path, text, 0o600) : rmSync(path, { force: true });
        write(rules);
        try {
          await load();
        } catch (error) {
          // The file must not say something that the firewall doesn't do.
          write(before);
          console.error("Couldn't change the firewall:", error);
          throw new AppProblem(
            "The firewall of this machine doesn't take the rules for the ports of this app.",
          );
        }
      }),
  };
}
