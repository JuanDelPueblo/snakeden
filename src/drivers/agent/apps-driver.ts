import { randomUUID } from "node:crypto";
import {
  type AppsDriver,
  moreChanges,
  newerChanges,
  type NewVersion,
  Problem,
  type Progress,
  type VmsDriver,
} from "../../core/drivers.ts";
import { secretsFile } from "../../config/app.ts";
import type {
  AppRequest,
  AppsState,
  ReportedApp,
} from "../../agent/protocol.ts";
import { requireSingle } from "./alerts.ts";
import {
  appIdOf,
  changeOf,
  imageLine,
  fileOf,
  isDen,
  type Place,
  sourceIdOf,
} from "./apps.ts";
import type { Link } from "./link.ts";
import { vmIdOf } from "./own.ts";
import { longestMs, type Pace } from "./pace.ts";

const verbs = { add: "Adding", change: "Changing", remove: "Removing" };

type Changes = NonNullable<ReportedApp["changes"]>;
type Actions = Omit<AppsDriver, "id" | "name" | "run">;

/** What the den does with the VMs of one machine. */
export const agentVms = (
  link: Link,
  pace: Pace,
): Pick<VmsDriver, "changeVm"> => ({
  async changeVm(vmId, action, progress) {
    requireSingle(link);
    const vm = link.own?.vms.find(
      ({ name }) => vmId === vmIdOf(link.id, { name }),
    );
    if (!vm) throw new Problem("This VM doesn't exist anymore.", 404);
    let last = action === "start" ? "Starting" : "Shutting down";
    progress.step(last);
    const id = randomUUID();
    progress.continues?.(id);
    await link.request(
      { kind: "control-vm", vm: vm.name, action },
      {
        onStep(title) {
          // The page names the VM already.
          const step = title.replace(` ${vm.name}`, "");
          if (step === last) return;
          last = step;
          progress.step(step);
        },
        limitMs: pace.changeMs,
        late: `${link.name} still hasn't finished. Check the VM.`,
        awayMs: pace.awayMs,
      },
      id,
    ).done;
  },
});

export const agentDns = (
  link: Link,
  pace: Pace,
): Required<Pick<AppsDriver, "pauseBlocking">> => ({
  async pauseBlocking(_, isPaused) {
    requireSingle(link);
    await link.request(
      { kind: "pause-blocking", pause: isPaused },
      {
        ...{ limitMs: 30_000, awayMs: pace.awayMs },
        late: `${link.name} takes too long to answer. Try again.`,
      },
    ).done;
  },
});

/** What the den does with the apps of one machine, through its agent. */
export function agentApps(link: Link, place: Place, pace: Pace): Actions {
  const { name: machine } = link;

  function state(): AppsState {
    if (!link.isReady || !link.apps) throw link.silent();
    return link.apps;
  }

  const findIn = ({ apps }: AppsState, appId: string) =>
    apps.find((one) => appIdOf(place, one) === appId);

  function find(appId: string): ReportedApp {
    const app = findIn(state(), appId);
    if (!app) throw new Problem("This app doesn't exist anymore.", 404);
    return app;
  }

  function findAutomation(automationId: string) {
    const [, id = "", job = ""] = automationId.split("/");
    const app = find(`${link.id}/${id}`);
    if (app.about.jobs.some(({ service }) => service === job)) {
      return { app, job };
    }
    throw new Problem("This automation doesn't exist anymore.", 404);
  }

  const quick = (late: string) => ({
    limitMs: pace.quickMs,
    late,
    awayMs: pace.graceMs,
  });

  /** Afterwards, `state` has what Git holds now. */
  async function check(): Promise<void> {
    await link.request(
      { kind: "check-apps" },
      quick(`${machine} is still asking Git. Try again in a moment.`),
    ).done;
  }

  function following(app: ReportedApp | undefined, progress: Progress) {
    let last: string | undefined;
    // Each step can be the one that ends this den.
    const restartsDen = app && place.hasDen && isDen(app);
    return {
      onStep(title: string) {
        if (title === last) return;
        last = title;
        progress.step(title, restartsDen ? { restartsDen } : undefined);
      },
      onNote: (note: string) => progress.step(note),
      limitMs: pace.changeMs,
      late: `${machine} still hasn't finished. Check the app.`,
      awayMs: pace.awayMs,
    };
  }

  async function carryOut(
    app: ReportedApp,
    request: AppRequest,
    progress: Progress,
  ): Promise<void> {
    requireSingle(link);
    const id = randomUUID();
    // The next den finds the result under this id, whatever happens to this one.
    progress.continues?.(id);
    await link.request(request, following(app, progress), id).done;
  }

  const deploy = (
    app: ReportedApp,
    { commit, id: seen }: Changes,
    progress: Progress,
    byItself?: true,
  ) =>
    carryOut(
      app,
      {
        ...{ kind: "deploy", app: app.id, commit, seen },
        ...(byItself && { byItself }),
      },
      progress,
    );

  /** Whether what Git has now holds the new version or the new settings. */
  function hasArrived(app: ReportedApp, version: NewVersion): boolean {
    const { settings, images } = version;
    if (settings) {
      const idOf = new Map(
        app.files?.map(({ path, id }) => [fileOf(place, app, path), id]),
      );
      return Object.entries(settings.contents).every(
        ([file, id]) => idOf.get(file) === id,
      );
    }
    return Object.entries(images).every(([service, image]) => {
      const change = app.changes?.images.find((one) => one.service === service);
      const now = app.services.find(({ name }) => name === service)?.image;
      return (change ? change.to : now) === image;
    });
  }

  /** What Git has besides the version, by file. */
  const othersOf = (app: ReportedApp, { files }: NewVersion) =>
    JSON.stringify(
      (app.files ?? []).filter(
        ({ path }) => !files.includes(fileOf(place, app, path)),
      ),
    );

  /**
   * Whether the files of a new version differ from before in more than its images. Somebody can push to
   * the same file while GitHub merges, and nobody has seen that.
   */
  function hasMore(
    before: ReportedApp,
    now: ReportedApp,
    { files, images, settings }: NewVersion,
  ): boolean {
    // Those are compared by what each file holds.
    if (settings) return false;
    const imagesOf = ({ changes }: ReportedApp) =>
      JSON.stringify(
        changes?.images.filter(({ service }) => !(service in images)) ?? [],
      );
    /** What else differs from the installed files. Undefined when it was too long to send. */
    const linesOf = (app: ReportedApp) => {
      const own = (app.changes?.files ?? []).filter(({ path }) =>
        files.includes(fileOf(place, app, path)),
      );
      if (own.some(({ diff }) => diff === undefined)) return undefined;
      return own
        .flatMap(({ diff = "" }) => diff.split("\n"))
        .filter((line) => /^[+-]/.test(line) && !imageLine.test(line))
        .join("\n");
    };
    const lines = linesOf(now);
    return (
      imagesOf(now) !== imagesOf(before) ||
      lines === undefined ||
      lines !== linesOf(before)
    );
  }

  /** Puts a new version or new settings into Git, and installs what Git has then. */
  async function install(
    appId: string,
    version: NewVersion,
    progress: Progress,
  ): Promise<void> {
    requireSingle(link);
    await check();
    const before = find(appId);
    const own = new Set(
      before.files?.map(({ path }) => fileOf(place, before, path)),
    );
    const { settings } = version;
    const { name } = before.about;
    if (!settings && !version.files.every((file) => own.has(file))) {
      throw new Problem(
        `${name} isn't made from this file in Git anymore, so this version isn't for it.`,
        409,
      );
    }
    if (before.changes?.id !== version.undeployed) throw moreChanges(name);
    // Otherwise Git would have the new version, and the machine would refuse it.
    if (before.busy) {
      throw new Problem(
        before.busy.action === "job"
          ? `An automation of ${name} is running. Try again when it's done.`
          : `${name} is still being changed. Try again when that's done.`,
        409,
      );
    }

    await version.accept(before.deployed?.commit);
    progress.step(
      settings
        ? "Waiting until the new settings arrive"
        : "Waiting until the new version arrives",
    );
    const end = performance.now() + pace.arrivalMs;
    for (;;) {
      await check();
      if (hasArrived(find(appId), version)) break;
      if (performance.now() > end) {
        throw new Problem(
          `Git has the new ${settings ? "settings" : "version"}, but ${machine} doesn't see ${settings ? "them" : "it"} yet. Try again in a few minutes.`,
          504,
        );
      }
      await Bun.sleep(pace.askMs);
    }
    const now = find(appId);
    const isOnlyThis =
      othersOf(now, version) === othersOf(before, version) &&
      !hasMore(before, now, version);
    if (!isOnlyThis) {
      throw new Problem(
        `Git has the new ${settings ? "settings" : "version"}, but also got other changes for ${name}. Look at them and try again.`,
        409,
      );
    }
    if (now.changes) {
      try {
        await deploy(now, now.changes, progress, version.automatic);
      } catch (error) {
        throw await settle(appId, error, version);
      }
    }
    version.arrived();
    // They may be just what brings it back. A new version leaves it stopped.
    if (settings && before.deployed && before.state === "stopped") {
      const start = { kind: "app-action" as const, action: "start" as const };
      await carryOut(now, { ...start, app: now.id }, progress);
    }
  }

  /**
   * After a failure: puts the version from before back into Git when the machine has tried the new one.
   * Settings stay in Git, because whoever has changed them wants to correct them.
   */
  async function settle(
    appId: string,
    error: unknown,
    version: Pick<NewVersion, "takeBack">,
  ): Promise<unknown> {
    if (!(error instanceof Problem) || !version.takeBack) return error;
    // It may only have been offline or busy. Then the version can still work.
    await check().catch(() => {});
    const app = link.apps && findIn(link.apps, appId);
    const { failedBefore, problems = [] } = app?.changes ?? {};
    // The machine refuses what its checks find, however often it's asked.
    if (!failedBefore && problems.length === 0) return error;
    try {
      await version.takeBack();
    } catch (problem) {
      if (!(problem instanceof Problem)) throw problem;
      return new Problem(
        `${error.message} Git still has the new version. ${problem.message}`,
        error.status,
      );
    }
    // Otherwise the page would show the version that failed as a change until the next look.
    await check().catch(() => {});
    return new Problem(
      `${error.message} Git has the version before again too.`,
      error.status,
    );
  }

  /** Makes the machine what its machine.toml says, one step for each change. */
  async function applyToMachine(
    seen: string,
    progress: Progress,
    /** Whether changes of apps follow. */
    isPart: boolean,
  ): Promise<void> {
    requireSingle(link);
    const id = randomUUID();
    progress.continues?.(id, isPart);
    let last: string | undefined;
    await link.request(
      { kind: "apply-machine", seen },
      {
        onStep(title) {
          if (title === last) return;
          last = title;
          progress.step(title);
        },
        limitMs: pace.changeMs,
        late: `${machine} still hasn't finished. Check the machine.`,
        awayMs: pace.awayMs,
      },
      id,
    ).done;
  }

  /** Installs what Git has now, as the person has seen it. */
  async function installChanges(
    app: ReportedApp,
    progress: Progress,
  ): Promise<void> {
    if (!app.changes) {
      throw new Problem(`${app.about.name} is up to date.`, 409);
    }
    await deploy(app, app.changes, progress);
  }

  return {
    async changeApp(appId, action, progress, version) {
      if (version) return await install(appId, version, progress);
      const app = find(appId);
      if (action === "update" || !app.deployed) {
        return await installChanges(app, progress);
      }
      await carryOut(
        app,
        { kind: "app-action", app: app.id, action },
        progress,
      );
    },

    isFor: (appId) => appId.startsWith(`${link.id}/`),

    async resumeChange(appId, job, progress, version) {
      const app = link.apps && findIn(link.apps, appId);
      try {
        const options = { ...following(app, progress), limitMs: longestMs };
        await link.follow(job, options).done;
      } catch (error) {
        throw version ? await settle(appId, error, version) : error;
      }
      version?.arrived();
    },

    async checkFiles(appId) {
      if (!appId.startsWith(`${link.id}/`) || !link.isReady) return;
      await check().catch(() => {});
    },

    async *appLogs(appId, lines, signal, service) {
      yield* link.followLogs(find(appId).id, lines, signal, service);
    },

    async undoApp(appId, snapshot, seen, progress) {
      const app = find(appId);
      const request = { kind: "undo-app" as const, app: app.id };
      await carryOut(app, { ...request, snapshot, seen }, progress);
    },

    async removeApp(appId, { keepData, installed: seen }, progress) {
      const app = find(appId);
      const data = keepData ? "keep" : "delete";
      const request = { kind: "remove-app" as const, app: app.id };
      await carryOut(app, { ...request, data, seen }, progress);
    },

    async installApp(appId, contents, progress) {
      requireSingle(link);
      progress.step("Waiting until the machine sees the app");
      const wanted = Object.entries(contents);
      const end = performance.now() + pace.arrivalMs;
      for (;;) {
        await check();
        const files = findIn(state(), appId)?.files ?? [];
        const idOf = new Map(files.map(({ path, id }) => [path, id]));
        const isHere =
          files.length === wanted.length &&
          wanted.every(([path, id]) => idOf.get(path) === id);
        if (isHere) break;
        if (performance.now() > end) {
          throw new Problem(`${machine} doesn't see the app in Git.`, 504);
        }
        await Bun.sleep(pace.askMs);
      }
      const app = find(appId);
      if (app.deployed) return;
      await installChanges(app, progress);
    },

    async hasApp(appId) {
      await check();
      const app = findIn(state(), appId);
      return app?.deployed !== undefined || app?.busy !== undefined;
    },

    async sealSecrets(appId, values) {
      await check();
      // A new app isn't in Git yet, and the machine doesn't mind.
      const app = findIn(state(), appId) ?? {
        id: appId.slice(link.id.length + 1),
        files: [],
      };
      const { commit } = state();
      if (!commit) throw link.silent();
      const { text } = await link.ask(
        {
          ...{ kind: "seal-secrets", app: app.id },
          ...{ commit: commit.id, values },
        },
        "sealed",
        quick(`${machine} hasn't encrypted the secrets. Try again.`),
      );
      return {
        file: fileOf(place, app, secretsFile),
        seen: app.files?.find((one) => one.path === secretsFile)?.id ?? "",
        text,
      };
    },

    async runAutomation(automationId, progress) {
      const { app, job } = findAutomation(automationId);
      await carryOut(app, { kind: "run-job", app: app.id, job }, progress);
    },

    async stopAutomation(automationId) {
      const { app, job } = findAutomation(automationId);
      await link.request(
        { kind: "stop-job", app: app.id, job },
        quick(`${machine} is still stopping it. Look again in a moment.`),
      ).done;
    },

    async automationLog(automationId) {
      const { app, job } = findAutomation(automationId);
      const { lines } = await link.ask(
        { kind: "read-job-log", app: app.id, job },
        "job-log",
        quick(`${machine} hasn't sent the log. Try again.`),
      );
      return lines;
    },

    checkConfig: () => check(),

    async applyConfig(sourceId, commit, progress) {
      if (sourceId !== sourceIdOf(place)) {
        throw new Problem("This config doesn't exist anymore.", 404);
      }
      const agreed = link.own?.look?.id;
      progress.step("Looking for newer changes");
      await check();
      const { apps, commit: now } = state();
      if (now?.id !== commit) throw newerChanges();
      const look = link.own?.look;
      // The machine can also have changed without Git, for example because a pool is gone.
      if (look && look.changes.length > 0 && look.id !== agreed) {
        throw new Problem(
          `Something else differs on ${machine} by now. Look at the changes and apply them again.`,
          409,
        );
      }
      // The den itself comes last, because its own update ends it.
      const changing = apps
        .flatMap((app) => {
          const change = changeOf(place, app);
          return change ? [{ app, change }] : [];
        })
        .sort((a, b) => Number(isDen(a.app)) - Number(isDen(b.app)));
      const problems: string[] = [];
      // First, because apps can need what it brings, such as a pool.
      if (look && look.changes.length > 0) {
        progress.step(`Changing ${machine}`);
        try {
          await applyToMachine(look.id, progress, changing.length > 0);
        } catch (error) {
          if (!(error instanceof Problem) || !link.isReady) throw error;
          problems.push(error.message);
          progress.fail?.();
        }
      }
      for (const { app, change } of changing) {
        const step = `${verbs[change.kind]} ${app.about.name}`;
        const endsDen = place.hasDen && isDen(app);
        if (endsDen && problems.length > 0) {
          // The next den would only know about its own change.
          problems.push(`${app.about.name} waits until this is solved.`);
          break;
        }
        progress.step(step, endsDen ? { restartsDen: true } : undefined);
        // One line for each app is enough here. The page of the app has the rest.
        const isPart =
          problems.length > 0 || app !== changing.at(-1)?.app || undefined;
        const quiet: Progress = {
          step() {},
          continues: (job) => progress.continues?.(job, isPart),
        };
        try {
          if (app.changes) await deploy(app, app.changes, quiet);
          else if (app.deployed) {
            await carryOut(
              app,
              {
                ...{ kind: "remove-app", app: app.id, data: "keep" },
                seen: app.deployed.folder,
              },
              quiet,
            );
          }
        } catch (error) {
          if (!(error instanceof Problem) || !link.isReady) throw error;
          problems.push(`${app.about.name}: ${error.message}`);
          progress.fail?.();
        }
      }
      if (problems.length > 0) throw new Problem(problems.join(" "));
    },
  };
}
