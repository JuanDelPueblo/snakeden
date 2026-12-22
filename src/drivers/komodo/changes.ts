import type { Types } from "komodo_client";
import { contentId } from "../../core/content-id.ts";
import {
  gitFile,
  moreChanges,
  type NewVersion,
  Problem,
  type Progress,
  type Undeployed,
} from "../../core/drivers.ts";
import type { AppAction } from "../../core/types.ts";
import { imageChanges } from "../github/versions.ts";
import {
  type Client,
  isLost,
  isPassing,
  plainText,
  QuotedProblem,
  requestProblem,
  statusOf,
} from "./api.ts";
import type { KnownApp } from "./apps.ts";
import {
  changedFiles,
  composeFiles,
  type ConfigRepo,
  findUndeployed,
  pathInRepo,
} from "./files.ts";

/** Core needs a few seconds to restart, and longer after an update of its own. */
const longestSilence = 3 * 60_000;
/** How long a new commit may take to arrive, and an app to pass its own health check. */
export const longestArrival = 3 * 60_000;
const longestRecovery = 10 * 60_000;
/**
 * Komodo doesn't fetch from Git again within five seconds. Core and each Periphery count for
 * themselves, so Core can know a commit while Periphery starts the app from the copy of an earlier
 * deploy. After this time it fetches again.
 */
const copyReuse = 6000;

/** The app was started, but from a commit without what is being installed. */
export class StartedOlder extends Problem {}

/** What a look at a started app needs to know. */
export type StartedApp = Pick<
  KnownApp,
  "name" | "source" | "komodoName" | "server"
> & {
  /** Its log can hold a password that it made up, so no problem may repeat any of it. */
  isSecretive?: true;
};

/** Starts an app, and once more when the machine still had an older copy of the files. */
export async function startWithNews(start: () => Promise<void>): Promise<void> {
  try {
    await start();
  } catch (error) {
    if (!(error instanceof StartedOlder)) throw error;
    await Bun.sleep(copyReuse);
    await start();
  }
}
/** The app was started, and nobody can tell whether it has what is being installed. */
class StartedUnknown extends Problem {}

export async function changeApp(
  client: Client,
  app: KnownApp,
  action: AppAction,
  progress: Progress,
): Promise<void> {
  if (!app.actions.includes(action)) {
    throw new Problem(`${app.name} can't do that right now.`, 409);
  }
  await runAction(client, app, action, progress);
  if (
    action === "stop" ||
    app.swarm ||
    (action === "restart" && app.runsKomodo)
  )
    return;
  progress.step("Checking that it keeps running");
  await checkKeepsRunning(client, app);
}

/** Puts a new version or new settings into Git, lets Komodo fetch them from there, and starts the app. */
export async function installVersion(
  client: Client,
  repo: ConfigRepo,
  app: KnownApp,
  version: NewVersion,
  progress: Progress,
): Promise<void> {
  // The last look at the app can be older than a change in Komodo, and a merge can't be called back.
  const { settings } = version;
  if (!(settings ? app.canDeploy : app.actions.includes("update"))) {
    throw new Problem(`${app.name} can't be updated right now.`, 409);
  }
  const stack = app.komodoName;
  const readFiles = async () => {
    const stacks = await client.read("ListStacks", { limit: 0 });
    const item = stacks.find(({ name }) => name === stack);
    if (!item) return undefined;
    await client.write("RefreshStackCache", { stack });
    const { config, info } = await client.read("GetStack", { stack });
    const linked = config?.linked_repo
      ? await client.read("GetRepo", { repo: config.linked_repo })
      : undefined;
    return {
      files: composeFiles(repo, item.info, config, linked),
      undeployed: config && findUndeployed(repo, item.info, config, info),
      contents: info?.remote_contents,
      commit: info?.latest_hash ?? "",
      runs: info?.deployed_hash ?? undefined,
      problem: info?.remote_errors?.[0]?.contents,
      nameOf: (path: string) =>
        gitFile(repo.name, item.info.branch, pathInRepo(config ?? {}, path)),
    };
  };
  const own = await readFiles().catch((error: unknown) => {
    throw requestProblem(error);
  });
  if (!own || !version.files.every((file) => own.files.includes(file))) {
    throw new Problem(
      settings
        ? `${app.name} isn't made from this file in Git anymore. Open its settings again.`
        : `${app.name} isn't made from this file in Git anymore, so this version isn't for it.`,
      409,
    );
  }

  // It couldn't fetch the change either, and can't say what else Git has for the app.
  if (own.problem !== undefined) {
    throw new Problem(
      `Komodo can't read the files of ${app.name} in Git. It says: ${usefulPart(own.problem)}`,
    );
  }

  /** Whether nothing else is in these files than what is being installed now. */
  const isOnly = async (
    images: Undeployed["images"],
    contents: Undeployed["contents"],
    commit: string,
  ) => {
    if (!settings) {
      return (
        images !== undefined &&
        Object.entries(images).every(
          ([service, image]) => version.images[service] === image,
        )
      );
    }
    const files = Object.entries(contents);
    if (files.every(([file, id]) => settings.contents[file] === id)) {
      return true;
    }
    // Komodo hides the secrets that it knows, so a file can look different from the one in Git.
    return (
      files.every(([file]) => file in settings.contents) &&
      (await settings.findIn(commit)) === "exact"
    );
  };

  const { undeployed } = own;
  if (
    undeployed &&
    undeployed.id !== version.undeployed &&
    !(await isOnly(undeployed.images, undeployed.contents, own.commit))
  ) {
    throw moreChanges(app.name);
  }

  await version.accept(own.runs);
  const news = settings ? "the new settings" : "the new version";
  /** Starts the app from what Git has now, if that holds nothing unexpected. */
  const startNews = async () => {
    progress.step(`Waiting until ${news} ${settings ? "arrive" : "arrives"}`);
    const now = await waitForVersion(client, stack, version);
    // Komodo's look before the merge can be a few seconds old, and the merge takes some too.
    for (const { path, before, after } of changedFiles(
      own.contents,
      now.contents,
    )) {
      const changes = imageChanges(before, after)?.map(
        ({ service, image }) => [service, image] as const,
      );
      const isExpected = await isOnly(
        changes && Object.fromEntries(changes),
        { [own.nameOf(path)]: contentId(after) },
        now.commit,
      );
      if (!isExpected) throw moreChanges(app.name);
    }
    if (settings && Object.keys(version.images).length === 0) {
      // A download could bring a newer version under the same name, which nobody has asked for.
      progress.step("Starting it with the new settings", {
        restartsDen: app.runsDen,
      });
      await finish(client, () =>
        client.execute("DeployStack", { stack, auto_pull: false }),
      );
    } else {
      await runAction(client, app, "update", progress);
    }
    await checkRunsVersion(client, app, version);
  };
  try {
    // Git can have changed before the second try, so that looks at it again too.
    await startWithNews(startNews);
  } catch (error) {
    if (!(error instanceof Problem) || error instanceof StartedUnknown) {
      throw error;
    }
    throw new Problem(
      `Git has ${news}, but ${app.name} ${settings ? "isn't using them" : "doesn't run it"} yet. ${error.message}`,
      error.status,
      { cause: error },
    );
  }
  version.arrived();
  if (app.swarm) return;
  progress.step("Checking that it's healthy");
  await checkKeepsRunning(client, app);
  await waitUntilHealthy(client, app, settings ? `with ${news}` : news);
}

/** Komodo looks at Git only now and then, unless it is asked to. Resolves to the files that it found. */
async function waitForVersion(
  client: Client,
  stack: string,
  { images, settings }: NewVersion,
) {
  const end = Date.now() + longestArrival;
  let problem = "";
  while (Date.now() < end) {
    try {
      await client.write("RefreshStackCache", { stack });
      const { info } = await client.read("GetStack", { stack });
      // The files say more than the id of the commit, because others may have come after it.
      const services = info?.latest_services ?? [];
      const has = Object.entries(images).every(([service, image]) =>
        services.some(
          (one) => one.service_name === service && one.image === image,
        ),
      );
      const commit = info?.latest_hash ?? "";
      if (has && (!settings || (await settings.findIn(commit)))) {
        return { contents: info?.remote_contents, commit };
      }
      problem = usefulPart(info?.remote_errors?.[0]?.contents ?? "");
    } catch (error) {
      if (error instanceof Problem || !isPassing(error))
        throw requestProblem(error);
    }
    await Bun.sleep(3000);
  }
  throw new Problem(
    `Komodo doesn't see it in Git. ${problem ? `It says: ${problem}` : "Check the Git account in Komodo."}`,
  );
}

/** The files can be right and the app still be the old one, for example when Komodo has its own copy. */
async function checkRunsVersion(
  client: Client,
  app: KnownApp,
  { images, settings }: NewVersion,
) {
  if (settings) {
    const deployed = await client
      .read("GetStack", { stack: app.komodoName })
      .then(({ info }) => info?.deployed_hash)
      .catch(unknown);
    const found =
      deployed &&
      (await settings.findIn(deployed).catch((error: unknown) => {
        if (!(error instanceof Problem)) throw error;
        throw new StartedUnknown(
          `${app.name} has started, but nobody can tell yet if it uses the new settings. ${error.message}`,
          error.status,
          { cause: error },
        );
      }));
    if (deployed && !found) {
      throw new StartedOlder("Komodo started it with older ones. Try again.");
    }
  }
  if (app.swarm) return;
  const services = await insist(() =>
    client.read("ListStackServices", { stack: app.komodoName }),
  );
  for (const { service, container } of services ?? []) {
    const image = images[service];
    if (!image || !container) continue;
    const now = await insist(() => inspect(client, app.server, container.name));
    if (now?.Config?.Image && now.Config.Image !== image) {
      throw new StartedOlder(`${service} still runs ${now.Config.Image}.`);
    }
  }
}

/** Only parts with a health check of their own can say whether they are healthy. */
export async function waitUntilHealthy(
  client: Client,
  app: StartedApp,
  /** What it runs now, for example "the new version". */
  news = "",
) {
  const runs = news ? `runs ${news}` : "started";
  const names = await insist(() => containerNames(client, app));
  const end = Date.now() + longestRecovery;
  for (const name of names ?? []) {
    let patience: number | undefined;
    for (;;) {
      const container = await insist(
        () => inspect(client, app.server, name),
        patience,
      );
      // It has answered before, so the key may look and the silence will end.
      patience = longestSilence;
      const { Status, Log = [] } = container?.State?.Health ?? {};
      if (Status === "unhealthy") {
        const said = app.isSecretive
          ? ""
          : usefulPart(Log.at(-1)?.Output ?? "");
        throw new Problem(
          `${app.name} ${runs}, but isn't healthy. ${said ? `It says: ${said}` : "Look at its logs."}`,
        );
      }
      if (Status !== "starting") break;
      if (Date.now() > end) {
        throw new Problem(
          `${app.name} ${runs}, but still isn't ready after 10 minutes. Look at its logs.`,
        );
      }
      await Bun.sleep(2000);
    }
  }
}

async function runAction(
  client: Client,
  app: KnownApp,
  action: AppAction,
  progress: Progress,
): Promise<void> {
  const run = (start: () => Promise<Types.Update>) => finish(client, start);
  const isStack = app.source === "stack";
  const stack = app.komodoName;
  const deployment = app.komodoName;

  switch (action) {
    case "stop":
      progress.step("Stopping");
      await run(() =>
        isStack
          ? client.execute("StopStack", { stack })
          : client.execute("StopDeployment", { deployment }),
      );
      return;

    case "start": {
      progress.step("Starting");
      const paused = app.containers.filter(({ paused }) => paused);
      if (paused.length > 0) {
        const services = paused.map(({ service }) => service);
        await run(() =>
          isStack
            ? client.execute("UnpauseStack", { stack, services })
            : client.execute("UnpauseDeployment", { deployment }),
        );
      }
      // "Start" only works on containers that exist. Deploying makes them.
      const mustDeploy = app.containers.length === 0 || app.startInstalls;
      // This finds nothing to do when every part was only paused.
      await run(() => {
        if (mustDeploy) {
          return isStack
            ? client.execute("DeployStack", { stack })
            : client.execute("Deploy", { deployment });
        }
        return isStack
          ? client.execute("StartStack", { stack })
          : client.execute("StartDeployment", { deployment });
      });
      // Compose leaves out a part that has no container, and calls that a success.
      const missing = app.services
        .map(({ name }) => name)
        .filter((name) => !app.containers.some((own) => own.service === name));
      if (!mustDeploy && missing.length > 0) {
        throw new Problem(
          `A part of ${app.name} is missing: ${missing.join(", ")}. Update the app to bring it back.`,
        );
      }
      break;
    }

    case "restart":
      progress.step("Restarting", { restartsDen: app.runsDen });
      if (app.runsKomodo) return restartKomodo(client, app);
      await run(() =>
        isStack
          ? client.execute("RestartStack", { stack })
          : client.execute("RestartDeployment", { deployment }),
      );
      break;

    case "update":
      // Komodo could download as part of the deploy, but it reports a deploy only at its end. Two
      // requests show which of the two takes so long, and a failed download changes nothing.
      if (!app.swarm) {
        progress.step("Downloading the new version");
        await run(() =>
          isStack
            ? client.execute("PullStack", { stack })
            : client.execute("PullDeployment", { deployment }),
        );
      }
      progress.step("Starting the new version", { restartsDen: app.runsDen });
      await run(() =>
        isStack
          ? // Komodo 2.3 doesn't know `auto_pull` here and looks for a download once more.
            client.execute("DeployStack", { stack, auto_pull: app.swarm })
          : client.execute("Deploy", { deployment }),
      );
      break;
  }
}

/**
 * Restarts Komodo by way of Komodo. Docker finishes each restart by itself, but the command that
 * asks for them runs inside Periphery, so Periphery has to stay up. Core is gone before it can note
 * the result: after the restart it marks the change as failed because of a "Komodo shutdown". Here
 * that is the sign of success.
 */
async function restartKomodo(client: Client, app: KnownApp) {
  const services = app.services
    .filter(({ image }) => !/\/komodo-periphery(:|@|$)/.test(image))
    .map(({ name }) => name);
  const update = await follow(client, () =>
    client.execute("RestartStack", { stack: app.komodoName, services }),
  );
  if (!update.success && !endedByShutdown(update)) {
    throw updateProblem(update);
  }
  // For its first seconds, Core doesn't know the state of anything.
  const end = Date.now() + longestSilence;
  while (Date.now() < end) {
    const state = await client
      .read("GetServerState", { server: app.server })
      .catch((error: unknown) => {
        if (!isPassing(error)) throw error;
      });
    if (state?.status === "Ok") return;
    await Bun.sleep(1000);
  }
  throw new Problem("Komodo is back, but it can't reach its machine.");
}

function endedByShutdown(update: Types.Update): boolean {
  return update.logs.at(-1)?.stage === "Komodo shutdown";
}

/** Runs something in Komodo and resolves when it worked. */
export async function finish(
  client: Client,
  start: () => Promise<Types.Update>,
  onNews?: (update: Types.Update) => void,
): Promise<void> {
  const update = await follow(client, start, onNews);
  if (update.success) return;
  throw updateProblem(await findCause(client, update));
}

/** Procedures and config sources only say which other change failed. The reason is in that one. */
async function findCause(
  client: Client,
  update: Types.Update,
): Promise<Types.Update> {
  const cause = update.logs
    .map(
      ({ stderr }) =>
        stderr.match(/(?:\/updates\/|see update )([0-9a-f]{24})/)?.[1],
    )
    .find((id) => id !== undefined);
  const inner = cause
    ? await client.read("GetUpdate", { id: cause }).catch(() => undefined)
    : undefined;
  return inner ?? update;
}

/** Why the last run of an automation failed, whoever started it. */
export async function lastFailure(
  client: Client,
  type: "Procedure" | "Action",
  id: string,
): Promise<string | undefined> {
  const { updates } = await client.read("ListUpdates", {
    query: { "target.type": type, "target.id": id, success: false },
  });
  const [last] = updates;
  if (!last) return undefined;
  const update = await client.read("GetUpdate", { id: last.id });
  return updateProblem(await findCause(client, update)).message;
}

/** Komodo answers at once with an "Update", its record of a change, and completes that later. */
async function follow(
  client: Client,
  start: () => Promise<Types.Update>,
  onNews?: (update: Types.Update) => void,
): Promise<Types.Update> {
  let sent = false;
  try {
    let update = await start();
    sent = true;
    const id = update._id?.$oid ?? "";
    let answeredAt = Date.now();
    while (update.status !== "Complete") {
      await Bun.sleep(1000);
      try {
        update = await client.read("GetUpdate", { id });
        answeredAt = Date.now();
        onNews?.(update);
      } catch (error) {
        const silent = Date.now() - answeredAt;
        if (!isPassing(error) || silent > longestSilence) throw error;
      }
    }
    return update;
  } catch (error) {
    if (isLost(error) || (sent && isPassing(error))) {
      throw new Problem(
        "Komodo stopped answering. Check the result before you try again.",
        504,
        { cause: error },
      );
    }
    throw requestProblem(error);
  }
}

/** The page already names the change that failed, so this only says why. */
function updateProblem(update: Types.Update): Problem {
  if (endedByShutdown(update)) {
    return new Problem("Komodo itself restarted in the middle. Try again.");
  }
  const text = update.logs
    .filter(({ success }) => !success)
    .map(({ stderr, stdout }) => stderr.trim() || stdout)
    .join("\n");
  if (/Resource is busy/.test(text)) {
    return new Problem(
      "Something else is changing it right now. Try again when that is done.",
      409,
    );
  }
  const reason = usefulPart(text);
  return reason
    ? new QuotedProblem(reason)
    : new Problem(
        "Komodo gave no reason. Look for this change on the Komodo page.",
      );
}

/** Finds the lines of a long command log that say what went wrong. */
export function usefulPart(log: string): string {
  const lines = plainText(log)
    .split("\n")
    .map((line) =>
      line
        .trim()
        .replace(/^(error response from daemon|error|failed):\s*/i, "")
        // Docker Compose repeats the value behind a mistake in an environment, maybe a password.
        .replace(
          /(unterminated quoted value|in variable name|invalid template:) .*/i,
          "$1 [hidden]",
        )
        .trim(),
    )
    // The rest of a stack trace, Komodo's banner above it, and what an action loads before it runs.
    .filter((line) => line !== "" && !/^(at\s|🚨|Download http)/u.test(line));
  const telling = lines.filter((line) =>
    /error|fail|denied|not found|invalid|cannot|can't|unable|refused|no such|unhealthy|timed? ?out/i.test(
      line,
    ),
  );
  // The last lines tell the most. Compose first repeats them for each image or container.
  const last = [...new Set(telling.length > 0 ? telling : lines)].slice(-2);
  const text = last
    .filter(
      (line, i) => !last.some((other, j) => i !== j && other.includes(line)),
    )
    .join("\n");
  return text.length > 400 ? `${text.slice(0, 400)}…` : text;
}

/**
 * Docker reports success as soon as a container has started, even if its program ends right away. So
 * this looks again for a few seconds. It asks the machine itself, because Komodo's own lists are up
 * to 15 seconds old.
 */
export async function checkKeepsRunning(client: Client, app: StartedApp) {
  const names = await insist(() => containerNames(client, app));
  if (!names) return;
  const restarts = new Map<string, number>();
  for (const wait of [1000, 3000, 4000]) {
    await Bun.sleep(wait);
    const containers = await Promise.all(
      names.map((name) => inspect(client, app.server, name).catch(unknown)),
    );
    for (const [i, container] of containers.entries()) {
      const state = container?.State;
      if (!container || !state) continue;
      const name = names[i]!;
      const count = container.RestartCount ?? 0;
      const before = restarts.get(name) ?? count;
      restarts.set(name, before);
      // Every container was just started, so none of them failed long ago.
      const failed = state.Status === "exited" && state.ExitCode !== 0;
      if (state.Status === "restarting" || count > before || failed) {
        throw await crashProblem(client, app, name);
      }
    }
  }
}

/** Asks again, because a deploy can add containers that the app didn't have before. */
async function containerNames(
  client: Client,
  app: StartedApp,
): Promise<string[]> {
  if (app.source === "deployment") {
    const { name } = await client
      .read("GetDeploymentContainer", {
        deployment: app.komodoName,
      })
      .then(({ container }) => container ?? { name: "" });
    return name ? [name] : [];
  }
  const services = await client.read("ListStackServices", {
    stack: app.komodoName,
  });
  return services.flatMap(({ container }) => container?.name ?? []);
}

async function inspect(client: Client, server: string, container: string) {
  return client.read("InspectContainer", { server, container });
}

/**
 * Asks again for a while, because a single lost answer says nothing about the app. Not for long at
 * first: without the right to look, Komodo 2.3 gives the same status as for a problem of its own.
 */
async function insist<T>(
  ask: () => Promise<T>,
  patience = 3000,
): Promise<T | undefined> {
  const end = Date.now() + patience;
  for (;;) {
    try {
      return await ask();
    } catch (error) {
      if (!isPassing(error) || Date.now() > end) return unknown(error);
    }
    await Bun.sleep(1000);
  }
}

/**
 * Without the right to look, or when Komodo has a problem of its own, the check passes: the change
 * itself did work.
 */
function unknown(error: unknown): undefined {
  const status = statusOf(error);
  if (status === 403 || status === 404 || isPassing(error)) return undefined;
  throw error;
}

async function crashProblem(
  client: Client,
  app: StartedApp,
  container: string,
): Promise<Problem> {
  const log = app.isSecretive
    ? undefined
    : await client
        .read("GetContainerLog", { server: app.server, container, tail: 20 })
        .catch(() => undefined);
  const said = usefulPart(log?.stderr.trim() || log?.stdout || "");
  return new Problem(
    `${app.name} started, but keeps stopping again. ${said ? `It says: ${said}` : "Look at its logs."}`,
  );
}

export async function runAutomation(
  client: Client,
  id: string,
  progress: Progress,
): Promise<void> {
  const [kind, komodoName = ""] = id.split(/\/(.*)/s);
  progress.step(kind === "action" ? "Running" : "Starting");
  if (kind === "action") {
    await finish(client, () =>
      client.execute("RunAction", { action: komodoName, args: {} }),
    );
    return;
  }
  let known = 0;
  await finish(
    client,
    () => client.execute("RunProcedure", { procedure: komodoName }),
    (update) => {
      const stages = startedStages(update);
      for (const stage of stages.slice(known)) progress.step(stage);
      known = stages.length;
    },
  );
}

/** A procedure notes each stage in the text of its first log when the stage starts. */
function startedStages({ logs }: Types.Update): string[] {
  return [
    ...plainText(logs[0]?.stdout ?? "").matchAll(/Executing stage: '(.*)'$/gm),
  ].map(([, stage = ""]) => stage);
}
