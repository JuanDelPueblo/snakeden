import type { Run } from "../run.ts";
import { AgentProblem } from "../system.ts";

export type Tailscale = {
  /** The address of this machine in the person's Tailscale network. */
  address: string;
  /** When the machine has to sign in again. Missing when that is switched off. */
  keyExpiry?: string;
};

/** Undefined while the machine isn't signed in. */
export async function readTailscale(run: Run): Promise<Tailscale | undefined> {
  let answer: { code: number; out: string };
  try {
    answer = await run(["tailscale", "status", "--json"]);
  } catch {
    throw new AgentProblem(
      "Tailscale isn't on this machine. Install it as https://tailscale.com/download/linux says, and run this again.",
    );
  }
  let status: {
    BackendState?: string;
    Self?: { TailscaleIPs?: string[]; KeyExpiry?: string };
  };
  try {
    status = Object(JSON.parse(answer.out));
  } catch {
    throw new AgentProblem(
      "Tailscale isn't running. Start it with: systemctl start tailscaled",
    );
  }
  const address = status.Self?.TailscaleIPs?.find((one) => !one.includes(":"));
  if (status.BackendState !== "Running" || !address) return undefined;
  const { KeyExpiry } = status.Self!;
  return { address, ...(KeyExpiry && { keyExpiry: KeyExpiry }) };
}

/** Shows the link to sign in, and waits until somebody has used it. */
export async function signInToTailscale(
  run: Run,
  say: (line: string) => void,
): Promise<Tailscale> {
  let found = await readTailscale(run);
  if (found) return found;
  say(
    "\nThis machine isn't in your Tailscale network yet. Open this link on any device and sign in:",
  );
  const { code, error } = await run(["tailscale", "up"], {
    timeoutMs: 30 * 60_000,
    onLine: (line) => {
      const [link] = /https:\/\/\S+/.exec(line) ?? [];
      if (link) say(`\n  ${link}\n`);
    },
  });
  if (code !== 0) {
    throw new AgentProblem(
      `Tailscale couldn't sign in: ${error.trim().split("\n").at(-1)}`,
    );
  }
  // The address can come a moment later.
  for (let attempt = 0; attempt < 30; attempt++) {
    found = await readTailscale(run);
    if (found) return found;
    await Bun.sleep(1000);
  }
  throw new AgentProblem(
    'Tailscale has no address for this machine yet. Look at "tailscale status".',
  );
}
