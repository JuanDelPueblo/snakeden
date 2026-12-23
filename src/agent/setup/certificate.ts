import { connect } from "node:tls";
import { AgentProblem } from "../system.ts";
import type { Step } from "./steps.ts";

const waitMs = 3 * 60_000;

export type IsTrusted = (name: string) => Promise<boolean>;

/** Whether Traefik on this machine has a certificate for a name that browsers trust. */
export function hasTrustedCertificate(
  name: string,
  port = 443,
): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(
      { host: "127.0.0.1", port, servername: name },
      () => {
        resolve(socket.authorized);
        socket.destroy();
      },
    );
    socket.setTimeout(10_000, () => {
      resolve(false);
      socket.destroy();
    });
    socket.on("error", () => resolve(false));
  });
}

export function certificateStep(
  name: string,
  /** Traefik asks once when it starts, and then not again for a long time. */
  askAgain: () => Promise<void>,
  isTrusted: IsTrusted = hasTrustedCertificate,
): Step {
  return {
    title: `Get the certificate for ${name}`,
    needed: async () =>
      (await isTrusted(name)) ? [] : [`Get a certificate for ${name}`],
    async apply(say) {
      say("This takes a minute or two");
      for (let attempt = 0; attempt < 2; attempt++) {
        if (attempt > 0) {
          say("Asking once more");
          await askAgain();
        }
        const end = performance.now() + waitMs;
        while (performance.now() < end) {
          if (await isTrusted(name)) return;
          await Bun.sleep(2000);
        }
      }
      throw new AgentProblem(
        `There is still no certificate for ${name}. "snakeden logs traefik" says why. Run setup again to try once more.`,
      );
    },
  };
}
