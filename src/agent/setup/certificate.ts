import { connect } from "node:tls";
import { AgentProblem } from "../system.ts";
import type { Step } from "./steps.ts";

const waitMs = 5 * 60_000;

/** Whether Traefik on this machine has a certificate for a name that browsers trust. */
function isTrusted(name: string, port: number): Promise<boolean> {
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

export function certificateStep(name: string, port = 443): Step {
  return {
    title: `Get the certificate for ${name}`,
    needed: async () =>
      (await isTrusted(name, port)) ? [] : [`Get a certificate for ${name}`],
    async apply(say) {
      say("This takes a minute or two");
      const end = performance.now() + waitMs;
      while (!(await isTrusted(name, port))) {
        if (performance.now() > end) {
          throw new AgentProblem(
            `There is still no certificate for ${name}. "snakeden logs traefik" says why. Traefik goes on trying, so run setup again in a few minutes.`,
          );
        }
        await Bun.sleep(2000);
      }
    },
  };
}
