import type { Client } from "../command/client.ts";
import type { AppsState, Job, ReportedApp, Request } from "../protocol.ts";
import { AgentProblem } from "../system.ts";
import type { Say, Step } from "./steps.ts";

const findIn = (state: AppsState | undefined, app: string) =>
  state?.apps.find(({ id }) => id === app);

/** What the service says about an app. Undefined when it isn't running yet. */
export async function readApp(
  client: Client,
  app: string,
): Promise<ReportedApp | undefined> {
  const state = await client.state().catch(() => undefined);
  return findIn(state?.apps, app);
}

/** Lets the service look at Git, which it may not know for the first seconds. */
export async function lookAtGit(client: Client): Promise<AppsState> {
  const end = performance.now() + 60_000;
  for (;;) {
    const { status, problem } = await client
      .request({ kind: "check-apps" })
      .catch((error: Error): Pick<Job, "status" | "problem"> => ({
        status: "failed",
        problem: error.message,
      }));
    if (status === "succeeded") return (await client.requireState()).apps;
    if (performance.now() > end) {
      throw new AgentProblem(problem ?? "The config repo can't be read.");
    }
    await Bun.sleep(1000);
  }
}

/** Installs an app, unless some version of it is there, and makes sure that it runs. */
export function appStep(
  client: Client,
  app: string,
  name: string,
  {
    needsRestart = () => false,
    isCurrent = () => true,
  }: {
    /** Whether it has to read something that is new since it was started. */
    needsRestart?: () => boolean;
    /** Whether what is installed has the values that setup knows. */
    isCurrent?: () => boolean;
  } = {},
): Step {
  return {
    title: `Start ${name}`,
    // A container runs before the program in it has read what is new for it.
    settlesWithinMs: 2 * 60_000,
    async needed() {
      const report = await readApp(client, app);
      const isUp =
        report &&
        ["running", "starting"].includes(report.state) &&
        !report.busy;
      if (isUp && !isCurrent()) return [`Give ${name} the new tokens`];
      return isUp && !needsRestart() ? [] : [`Start ${name}`];
    },
    async apply(say) {
      if (!isCurrent()) await updateApp(client, app, say);
      await installApp(client, app, say);
      if (needsRestart()) await restartApp(client, app, say);
    },
  };
}

/** An earlier setup may have asked for a change before it was interrupted. */
async function waitUntilFree(client: Client, app: string): Promise<void> {
  while ((await readApp(client, app))?.busy) await Bun.sleep(500);
}

export async function installApp(
  client: Client,
  app: string,
  say: Say,
): Promise<void> {
  await waitUntilFree(client, app);
  const report = findIn(await lookAtGit(client), app);
  if (!report) {
    throw new AgentProblem(
      `The config repo has no app ${app} for this machine.`,
    );
  }
  const { deployed, changes, state } = report;
  if (!deployed) {
    if (!changes)
      throw new AgentProblem(report.problem ?? `Git has no ${app}.`);
    if (changes.problems.length > 0) {
      throw new AgentProblem(`${app}: ${changes.problems.join(" ")}`);
    }
    const { commit, id: seen } = changes;
    await carryOut(client, { kind: "deploy", app, commit, seen }, say);
  } else if (state !== "running") {
    await carryOut(client, { kind: "app-action", app, action: "start" }, say);
  }
}

/** Installs what Git has for an app that is there already. */
export async function updateApp(
  client: Client,
  app: string,
  say: Say,
): Promise<void> {
  await waitUntilFree(client, app);
  const changes = findIn(await lookAtGit(client), app)?.changes;
  if (!changes) return;
  const { commit, id: seen } = changes;
  await carryOut(client, { kind: "deploy", app, commit, seen }, say);
}

export const restartApp = (client: Client, app: string, say: Say = () => {}) =>
  carryOut(client, { kind: "app-action", app, action: "restart" }, say);

async function carryOut(
  client: Client,
  request: Request,
  say: Say,
): Promise<void> {
  let last: string | undefined;
  const { status, problem } = await client.request(request, ({ step }) => {
    if (!step || step === last) return;
    last = step;
    say(step);
  });
  if (status !== "succeeded") {
    throw new AgentProblem(
      problem ??
        "Something unexpected went wrong. The log of the machine has the details.",
    );
  }
}
