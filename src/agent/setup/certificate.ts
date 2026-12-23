import { connect } from "node:tls";
import type { Run } from "../run.ts";
import { AgentProblem } from "../system.ts";
import type { Step } from "./steps.ts";

const second = 1000;
const defaultTiming = {
  /** How long all of it may take. */
  limitMs: 6 * 60 * second,
  /** How long Traefik may say nothing until it's asked once more. */
  silentMs: 3 * 60 * second,
  lookMs: 2 * second,
  /** How long to wait after a failure. It doubles each time. */
  pauseMs: 5 * second,
};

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

/** What Traefik has said since it was started. Nothing when it can't be read. */
export async function readTraefikLog(run: Run, app: string): Promise<string> {
  try {
    const label = `label=com.docker.compose.project=${app}`;
    const found = await run(["docker", "ps", "--quiet", "--filter", label]);
    const [id] = found.out.trim().split("\n");
    if (found.code !== 0 || !id || !/^[0-9a-f]+$/.test(id)) return "";
    const { out, error } = await run([
      ...["docker", "logs", "--timestamps", "--tail", "500", id],
    ]);
    return `${out}\n${error}`;
  } catch {
    return "";
  }
}

export type Failure = {
  /** The line of the log, which tells one failure from the next. */
  line: string;
  /** What Traefik itself says. */
  said: string;
  /** The same for people. */
  reason: string;
  /**
   * "way": nobody has heard Traefik, so it can ask again. "refused": it was heard, and Let's Encrypt counts
   * how often that happens. "final": the same would happen again.
   */
  kind: "way" | "refused" | "final";
};

/** Each goes with what it means. The first one that fits counts. */
const reasons: [RegExp, string, Failure["kind"]][] = [
  [
    /rateLimited/,
    "Let's Encrypt gives out no more certificates for this domain for now.",
    "final",
  ],
  [
    /acme:error:caa/,
    "A CAA record of the domain doesn't allow Let's Encrypt. Change it at Cloudflare.",
    "final",
  ],
  [
    /acme:error:(dns|unauthorized)/,
    "Let's Encrypt doesn't see the record that Traefik has added at Cloudflare.",
    "refused",
  ],
  [
    /Invalid access token|Authentication error/,
    "Cloudflare doesn't accept the token from Traefik.",
    "final",
  ],
  [
    /time limit exceeded/,
    "The record that Traefik has added at Cloudflare didn't show up in time. Traefik asks the name servers 1.1.1.1 and 1.0.0.1, so port 53 to them has to be open.",
    "refused",
  ],
  [
    /not yet valid|has expired/,
    "Traefik doesn't trust the certificate of the other side. The clock of this machine may be wrong.",
    "way",
  ],
  [
    /dial tcp: lookup/,
    "Traefik can't look up names, because the name server of this machine doesn't answer it.",
    "way",
  ],
  [
    /unable to communicate with the API server|dial tcp|i\/o timeout/,
    "Traefik can't reach Let's Encrypt or Cloudflare over the network.",
    "way",
  ],
  [
    /serverInternal|acme: error: 5\d\d/,
    "Let's Encrypt has a problem of its own.",
    "refused",
  ],
  [/cloudflare/, "Traefik can't add its record at Cloudflare.", "refused"],
];

/** The last time that Traefik didn't get a certificate. */
export function findFailure(log: string): Failure | undefined {
  // Traefik colours its lines.
  const line = Bun.stripANSI(log)
    .split("\n")
    .findLast((one) => one.includes("Unable to obtain ACME certificate"));
  if (!line) return undefined;
  const [, quoted] = /error=("(?:[^"\\]|\\.)*")/.exec(line) ?? [];
  const said = (quoted ? unquote(quoted) : line)
    .replace(/[\s\p{C}]+/gu, " ")
    .trim()
    .slice(0, 400);
  const [, reason = "Traefik got no certificate.", kind = "refused"] =
    reasons.find(([sign]) => sign.test(said)) ?? [];
  return { line, said, reason, kind };
}

function unquote(text: string): string {
  try {
    return String(JSON.parse(text));
  } catch {
    // Go quotes some signs in another way.
    return text.slice(1, -1);
  }
}

export function certificateStep(
  name: string,
  {
    askAgain,
    readLog,
    isTrusted = hasTrustedCertificate,
    timing: given,
  }: {
    /** Traefik asks once when it starts. When that fails, it doesn't try again for a long time. */
    askAgain: () => Promise<void>;
    readLog: () => Promise<string>;
    isTrusted?: IsTrusted;
    timing?: Partial<typeof defaultTiming>;
  },
): Step {
  const timing = { ...defaultTiming, ...given };
  return {
    title: `Get the certificate for ${name}`,
    needed: async () =>
      (await isTrusted(name)) ? [] : [`Get a certificate for ${name}`],
    async apply(say) {
      say("This takes a minute or two");
      const end = performance.now() + timing.limitMs;
      let askedAt = performance.now();
      let { pauseMs } = timing;
      let isSecond = false;
      const again = async () => {
        say("Asking once more");
        await askAgain();
        askedAt = performance.now();
      };
      // From an earlier setup, or from a moment ago. What was wrong may be right by now.
      let failure = findFailure(await readLog());
      if (failure && !(await isTrusted(name))) {
        say(failure.reason);
        await again();
      }
      while (performance.now() < end) {
        if (await isTrusted(name)) return;
        const last = findFailure(await readLog());
        if (last && last.line !== failure?.line) {
          if (last.reason !== failure?.reason) say(last.reason);
          failure = last;
          if (last.kind === "final") break;
          if (last.kind === "refused") {
            if (isSecond) break;
            isSecond = true;
          }
          await Bun.sleep(Math.min(pauseMs, end - performance.now()));
          pauseMs *= 2;
          await again();
        } else if (!isSecond && performance.now() - askedAt > timing.silentMs) {
          isSecond = true;
          await again();
        }
        await Bun.sleep(timing.lookMs);
      }
      throw new AgentProblem(
        `There is still no certificate for ${name}. ${
          failure
            ? `${failure.reason} Traefik says: "${failure.said}"`
            : '"snakeden logs traefik" may say why.'
        }\nRun setup again to try once more.`,
      );
    },
  };
}
