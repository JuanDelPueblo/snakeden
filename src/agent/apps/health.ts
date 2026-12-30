import { get } from "node:http";
import { get as getSecurely } from "node:https";
import { setTimeout as sleep } from "node:timers/promises";
import type { Container, Docker } from "../docker/types.ts";
import type { Version } from "./state.ts";
import { AppProblem, type ServiceReport } from "./types.ts";

export type HealthTiming = {
  /** How long an app gets to work. */
  limitMs: number;
  /** The same while a health check still says that it's starting, for example to change a large database. */
  startingLimitMs: number;
  /** How long a service without a health check has to run before anybody believes it. */
  steadyMs: number;
  /** After this time, a service that exited repeatedly won't recover. */
  crashingMs: number;
  /** How long Traefik needs at the most to see a new file. */
  traefikMs: number;
  everyMs: number;
};

export const defaultTiming: HealthTiming = {
  limitMs: 5 * 60_000,
  startingLimitMs: 30 * 60_000,
  steadyMs: 10_000,
  crashingMs: 90_000,
  traefikMs: 5_000,
  everyMs: 1_000,
};

/** Where Traefik listens on this machine. */
export type Traefik = { host: string; port: number };

/** Throws an `AppProblem` that says what doesn't work, unless everything does in time. */
export async function waitUntilHealthy(
  docker: Docker,
  app: string,
  version: Version,
  traefik: Traefik,
  timing: HealthTiming,
): Promise<void> {
  const start = performance.now();
  while (true) {
    const containers = await docker.containers(app);
    const passed = performance.now() - start;
    let verdict = judge(version.services, containers, passed, timing);
    if (verdict.is === "good") {
      const why = await findSilent(version, containers, traefik, {
        isTraefikReady: passed > timing.traefikMs,
      });
      if (!why) return;
      verdict = { is: "waiting", why };
    }
    const limit = containers.some(({ health }) => health === "starting")
      ? timing.startingLimitMs
      : timing.limitMs;
    if (verdict.is === "bad" || passed > limit) {
      throw new AppProblem(verdict.why);
    }
    await sleep(timing.everyMs);
  }
}

type Verdict = { is: "good" } | { is: "waiting" | "bad"; why: string };

/** What the containers alone say, some time after the start. */
export function judge(
  services: Version["services"],
  containers: Container[],
  passed: number,
  timing: HealthTiming,
): Verdict {
  let waiting: Verdict | undefined;
  for (const { name, role } of services) {
    if (role === "job") continue;
    const own = containersOf(name, containers);
    if (own.length === 0) {
      waiting ??= { is: "waiting", why: `${name} doesn't start.` };
    }
    for (const container of own) {
      const verdict = judgeOne(name, role, container, passed, timing);
      if (verdict.is === "bad") return verdict;
      if (verdict.is === "waiting") waiting ??= verdict;
    }
  }
  return waiting ?? { is: "good" };
}

function whyNoStart(name: string, { startProblem }: Container): string {
  const { is, at = "" } = startProblem ?? {};
  const [, address, port] = /^\[?(.*?)\]?:(\d+)$/.exec(at) ?? [];
  switch (is) {
    case "port-in-use":
      return `Another program on this machine uses port ${port ?? at}, and ${name} needs it. Find it with "ss -ltnp" and stop it.`;
    case "no-address":
      return `This machine doesn't have the address ${address ?? at}, and ${name} listens on it. Correct "ports" in the Compose file.`;
    case "no-device":
      return `This machine has no ${at}, and ${name} needs it. Correct "devices" in the Compose file.`;
    default:
      return `Docker couldn't start ${name}. Check the service settings.`;
  }
}

function judgeOne(
  name: string,
  role: "service" | "once",
  container: Container,
  passed: number,
  timing: HealthTiming,
): Verdict {
  if (failedToStart(container)) {
    return {
      is: "bad",
      why: whyNoStart(name, container),
    };
  }
  const { state, health, exitCode, restarts, restart, startedAt } = container;
  const waiting = (why: string): Verdict => ({ is: "waiting", why });
  switch (state) {
    case "running": {
      if (health === "unhealthy") {
        return waiting(`${name} runs, but its health check fails.`);
      }
      if (health === "starting") {
        return waiting(`${name} takes too long to start.`);
      }
      const age = startedAt ? Date.now() - Date.parse(startedAt) : 0;
      return health === "healthy" || age >= timing.steadyMs
        ? { is: "good" }
        : waiting(
            restarts > 1
              ? `${name} exited repeatedly.`
              : `${name} hasn't run long enough to confirm it started.`,
          );
    }
    case "restarting": {
      const why = `${name} exited repeatedly, most recently with exit code ${exitCode}.`;
      const isHopeless = restarts >= 5 && passed > timing.crashingMs;
      return { is: isHopeless ? "bad" : "waiting", why };
    }
    case "exited":
    case "dead": {
      if (role === "once" && exitCode === 0) return { is: "good" };
      const why =
        role === "service" && exitCode === 0
          ? `${name} ended by itself. If it is meant to, give it restart: "no" in the Compose file.`
          : `${name} ended with exit code ${exitCode}.`;
      const comesBack = restart === "always" || restart === "unless-stopped";
      return { is: comesBack ? "waiting" : "bad", why };
    }
    default:
      return waiting(`${name} doesn't start.`);
  }
}

const containersOf = (service: string, containers: Container[]) =>
  containers.filter((one) => one.service === service && !one.isOneOff);

/** The address that doesn't answer yet, in a sentence. */
async function findSilent(
  version: Version,
  containers: Container[],
  traefik: Traefik,
  { isTraefikReady }: { isTraefikReady: boolean },
): Promise<string | undefined> {
  for (const { host, path, server } of version.addresses) {
    const answer = await ask(
      `https://${traefik.host}:${traefik.port}${path}`,
      host,
    );
    if (answer === "unreachable") {
      // Without Traefik, nobody can say more about this app.
      if (!version.isTraefik) return undefined;
      return "Traefik doesn't listen for connections.";
    }
    if (answer === "unclear") continue;
    if ([502, 503, 504].includes(answer.status)) {
      return `Traefik can't reach this app for ${host}. Check the port in traefik.yaml.`;
    }
    if (answer.isUnknown) {
      // An app can say the same word for word. Then it does so without Traefik, too.
      const direct = isTraefikReady
        ? await askServer(server, containers, host, path)
        : undefined;
      if (typeof direct === "object" && direct.isUnknown) continue;
      return `Traefik doesn't know the address ${host}. Check traefik.yaml.`;
    }
  }
  return undefined;
}

type Answer = { status: number; /** Nobody is there. */ isUnknown: boolean };

async function askServer(
  server: string | undefined,
  containers: Container[],
  host: string,
  path: string,
) {
  if (!server || !URL.canParse(server)) return undefined;
  const { hostname, port, protocol } = new URL(server);
  const network = containers
    .flatMap(({ networks }) => networks)
    .find(({ names }) => names.includes(hostname));
  if (!network) return undefined;
  const place = `${network.address}:${port || (protocol === "https:" ? 443 : 80)}`;
  return await ask(`${protocol}//${place}${path}`, host);
}

/**
 * Asks like a browser would, but at this place and whoever the certificate is for. The answer is
 * "unclear" when it fails because of the certificate, which isn't judged here.
 */
function ask(
  url: string,
  host: string,
): Promise<Answer | "unreachable" | "unclear"> {
  return new Promise((resolve) => {
    const isSecure = url.startsWith("https:");
    const request = (isSecure ? getSecurely : get)(
      url,
      {
        headers: { host },
        agent: false,
        timeout: 10_000,
        ...(isSecure && { servername: host, rejectUnauthorized: false }),
      },
      (response) => {
        const status = response.statusCode ?? 0;
        if (status !== 404) {
          // The rest may never end, for example in a stream of events.
          response.destroy();
          resolve({ status, isUnknown: false });
          return;
        }
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (part: string) => {
          body += part;
          if (body.length > 100) response.destroy();
        });
        const end = () =>
          resolve({
            status,
            isUnknown: body === "404 page not found\n",
          });
        response.on("close", end);
        response.on("error", end);
      },
    );
    request.on("timeout", () => {
      request.destroy();
      resolve({ status: 504, isUnknown: false });
    });
    request.on("error", (error: Error & { code?: string }) => {
      if (error.code === "ECONNREFUSED") resolve("unreachable");
      else if (
        /alert|handshake|certificate|SSL/i.test(`${error.code} ${error}`)
      )
        resolve("unclear");
      else resolve({ status: 502, isUnknown: false });
    });
  });
}

/** A deploy should respect a stop made outside SnakeDen, but a failed service still needs repair. */
export function isStoppedByHand(containers: Container[]): boolean {
  const lasting = containers.filter(
    ({ restart, isOneOff }) => restart !== "no" && !isOneOff,
  );
  // Docker may send SIGTERM or SIGKILL if the service doesn't exit cleanly on stop.
  return (
    lasting.length > 0 &&
    lasting.every(
      ({ state, failure, restart, exitCode }) =>
        state === "exited" &&
        !failure &&
        (restart !== "on-failure" || [0, 137, 143].includes(exitCode)),
    )
  );
}

function failedToStart({ state, failure }: Container): boolean {
  return (
    failure === "start" &&
    (state === "created" || state === "exited" || state === "dead")
  );
}

/** Check every replica after Docker starts or reconnects. */
export function needsStart(
  services: Version["services"],
  containers: Container[],
): boolean {
  return services.some(({ name, role }) => {
    if (role === "job") return false;
    const own = containersOf(name, containers);
    return (
      own.length === 0 ||
      own.some((container) => {
        // A port can fail to bind before the host gets its address. Docker won't
        // retry that start, even with "always". Respect a normal docker stop.
        if (failedToStart(container)) return true;
        const { restart, state } = container;
        if (
          role === "once" ||
          restart === "always" ||
          restart === "unless-stopped"
        )
          return false;
        return (
          state !== "running" && state !== "restarting" && state !== "paused"
        );
      })
    );
  });
}

/** Whether all that should run does, healthy or not. */
export const isRunning = (
  services: Version["services"],
  containers: Container[],
): boolean =>
  services
    .filter(({ role }) => role === "service")
    .every(({ name }) => {
      const own = containersOf(name, containers);
      return own.length > 0 && own.every(({ state }) => state === "running");
    });

/** Check once before clearing a startup problem, without restarting a running app. */
export async function isHealthy(
  version: Version,
  containers: Container[],
  traefik: Traefik,
): Promise<boolean> {
  const verdict = judge(version.services, containers, 0, defaultTiming);
  if (verdict.is !== "good") return false;
  const why = await findSilent(version, containers, traefik, {
    isTraefikReady: true,
  });
  return why === undefined;
}

/** How a service is now, for the report. */
export function stateOf(
  { name, role }: Version["services"][number],
  containers: Container[],
): Pick<ServiceReport, "state" | "startedAt"> {
  if (role === "job") {
    const runs = containers.some(
      (one) => one.service === name && one.isOneOff && one.state === "running",
    );
    return { state: runs ? "running" : "stopped" };
  }
  const states = containersOf(name, containers).map((one) =>
    stateOfContainer(role, one),
  );
  // The worst one counts, when it has several.
  const order = [
    ...["failed", "unhealthy", "stopped", "starting", "running", "done"],
  ] as ServiceReport["state"][];
  const state = order.find((one) => states.includes(one)) ?? "stopped";
  const startedAt = containersOf(name, containers)[0]?.startedAt;
  return {
    state,
    ...(startedAt && ["running", "unhealthy"].includes(state) && { startedAt }),
  };
}

function stateOfContainer(
  role: "service" | "once",
  container: Container,
): ServiceReport["state"] {
  if (failedToStart(container)) return "failed";
  const { state, health, exitCode } = container;
  switch (state) {
    case "running":
      if (health === "unhealthy") return "unhealthy";
      return health === "starting" ? "starting" : "running";
    case "restarting":
      return "failed";
    case "exited":
    case "dead":
      if (role === "once") return exitCode === 0 ? "done" : "failed";
      return "stopped";
    default:
      return "stopped";
  }
}
