import { randomBytes, randomUUID } from "node:crypto";
import { describeVersion } from "../../core/system-version.ts";
import { restartedWithout } from "../../core/change-words.ts";
import type { Den } from "../../core/den.ts";
import { PartlyDone, Problem, type Progress } from "../../core/drivers.ts";
import { hideInLog, logError } from "../../core/log.ts";
import { isUp, type MachineCare } from "../../core/machine-care.ts";
import {
  type MachineEntry,
  machineIdOf,
  type MachineList,
} from "../../core/machine-list.ts";
import type {
  ConfigAccess,
  HomeDen,
  Job,
  Report,
  Request,
  RequestKind,
} from "../../agent/protocol.ts";
import { hashOf, type KeyPair } from "../../agent/seal.ts";
import type { Doorman } from "./door.ts";
import { copiedAdvice, copiedProblem } from "./alerts.ts";
import { agentDriver } from "./driver.ts";
import { type Followed, Link } from "./link.ts";
import { adoptJobs } from "./other-den.ts";
import { adoptUpdates } from "./debian-updates.ts";
import type { Pace } from "./pace.ts";
import type { FindNewest, FindRelease } from "./releases.ts";
import type { MachineStore, Refusal, Restarting } from "./store.ts";

const minute = 60_000;
const invitationMs = 30 * minute;
/** The clock of the den may be corrected by this much while a command waits. */
const correctionMs = 5 * minute;
const longestName = 60;

export type CareOptions = {
  store: MachineStore;
  /** Makes the keys of the den when there are none. */
  keys: () => KeyPair;
  /** Where machines reach the den, without a path. */
  origin: string;
  machines: MachineList;
  findRelease: FindRelease;
  findNewest: FindNewest;
  /** Names this run of the machine that the den is on. */
  ownBootId?: string;
  /** The config repo on GitHub, as "owner/name". A home den only hears of it later. */
  repo?: string | (() => string | undefined);
  /** What machines need to read it, and to download private images. */
  access?: ConfigAccess;
  /** Set for a den at home, which gets its machines from the main den. */
  isHome?: boolean;
  pace: Pace;
  /** In milliseconds. Only tests set another clock. */
  now: () => number;
};

const anotherUpdate = () =>
  new Problem("Another update has come out. Look at it and try again.", 409);

const refusals: Record<Refusal, string> = {
  unknown: "This command doesn't work anymore. Get a new one in SnakeDen.",
  expired: "This command is too old. Get a new one in SnakeDen.",
  used: "Another machine has used this command. Get a new one in SnakeDen. If that machine isn't yours, remove it there.",
  "key-taken":
    "This machine is in SnakeDen under another name. Remove that one first.",
};

/** Requests that something else can happen next to. */
const harmless: RequestKind[] = [
  ...(["report", "test-disk", "check-apps", "seal-secrets"] as const),
  // It ends by itself when something else needs the machine.
  ...(["download-update", "make-space"] as const),
];

/** What a job that another den began is called. Requests without an entry end soon. */
const jobs: Partial<
  Record<
    RequestKind,
    {
      title: string;
      timeoutMs: number;
      /** Otherwise the kind. */ action?: string;
    }
  >
> = {
  "download-update": {
    title: "Download the update for",
    timeoutMs: 45 * minute,
  },
  // On SnakeDen's own system, it's a part of a restart.
  "install-update": {
    ...{ action: "install-updates", title: "Install updates on" },
    timeoutMs: 60 * minute,
  },
  "go-back": {
    title: "Go back to an older system on",
    timeoutMs: 15 * minute,
  },
  "switch-system": {
    action: "go-back",
    title: "Go back to an older system on",
    timeoutMs: 45 * minute,
  },
  "resume-updates": {
    title: "Resume the updates of",
    timeoutMs: 45 * minute,
  },
  "update-agent": {
    title: "Update SnakeDen's program on",
    timeoutMs: 10 * minute,
  },
};

export function agentCare(options: CareOptions): {
  care: MachineCare;
  doorman: Doorman;
} {
  const { store, machines, findRelease, pace, now } = options;
  type Kept = { link: Link; takeOut: () => void };
  const kept = new Map<string, Kept>();
  /** The machines that are being taken out. */
  const leaving = new Set<string>();
  /** Ends the changes on a machine when it's expelled. */
  const endings = new Map<string, PromiseWithResolvers<never>>();
  let started: { den: Den; signal: AbortSignal } | undefined;
  let tellRemoved = (_: string) => {};
  /** Whom the machines may trust besides this den. */
  let home: { den: HomeDen; uses: (id: string) => boolean } | undefined;

  const running = () => {
    if (!started) throw new Error("The den hasn't started yet.");
    return started;
  };

  function keep({ id, name }: MachineEntry): Link {
    const known = kept.get(id);
    if (known) return known.link;
    const { den, signal } = running();
    const link = new Link(id, name, pace, signal, options.access, () =>
      options.isHome ? "no say" : home?.uses(id) ? home.den : undefined,
    );
    adoptJobs(link, den, {
      role: options.isHome ? "home" : "main",
      // A machine that listens to one den only can't say that another one has asked for something.
      isShared: () => options.isHome === true || home?.uses(id) === true,
      now,
    });
    adoptUpdates(link, den, now);
    const takeOut = den.addDriver(
      agentDriver(
        link,
        findRelease,
        pace,
        {
          repo:
            typeof options.repo === "function" ? options.repo() : options.repo,
          ownBootId: options.ownBootId,
          // A home den can be the older one of the two.
          ...(!options.isHome && { findNewest: options.findNewest }),
        },
        (answers) => machines.setCanSetUpAgain(id, !answers),
      ),
    );
    kept.set(id, { link, takeOut });
    // Only a den that has just started can meet a job that it doesn't know.
    const stop = link.listen((event) => {
      if (event !== "report") return;
      stop();
      const job = link.report!.jobs.findLast(
        ({ status, kind }) => status === "running" && jobs[kind],
      );
      // What the other den has begun is shown as its change.
      const isOwn = !job?.den || (job.den === "home") === !!options.isHome;
      if (job && isOwn && isInterrupted(id, job)) takeOver(link, job);
    });
    return link;
  }

  /** Whether a den before this one began it. A machine could make up any other. */
  function isInterrupted(id: string, { kind }: Job): boolean {
    const [last] = running().den.operations.page({
      targetKind: "machine",
      targetId: id,
    }).operations;
    const action = jobs[kind]?.action ?? kind;
    return last?.status === "interrupted" && last.action === action;
  }

  /** Ends with a `Problem` when the machine is expelled meanwhile, whatever `work` still waits for. */
  function unlessExpelled<T>(id: string, work: Promise<T>): Promise<T> {
    let ending = endings.get(id);
    if (!ending) {
      ending = Promise.withResolvers<never>();
      ending.promise.catch(() => {});
      endings.set(id, ending);
    }
    return Promise.race([work, ending.promise]);
  }
  const change =
    <A extends unknown[]>(run: (id: string, ...rest: A) => Promise<void>) =>
    (id: string, ...rest: A) =>
      unlessExpelled(id, run(id, ...rest));

  /** Shows a job that began under another den as a change. */
  function takeOver(link: Link, { id, kind }: Job): void {
    const run = (progress: Progress) =>
      link.follow(id, changing(link, progress)).done;
    const { title, timeoutMs, action = kind } = jobs[kind]!;
    startOperation(link, action, `${title} ${link.name}`, timeoutMs, run);
  }

  function startOperation(
    { id, name }: Link,
    action: string,
    title: string,
    timeoutMs: number,
    run: (progress: Progress) => Promise<void>,
  ): void {
    const target = { kind: "machine" as const, id, name };
    try {
      running().den.operations.start(
        { title, action, target, timeoutMs },
        (progress) => unlessExpelled(id, run(progress)),
      );
    } catch (error) {
      // Another change on this machine is already shown.
      if (!(error instanceof Problem)) throw error;
    }
  }

  function changing({ name }: Link, progress: Progress, first?: string) {
    let last = first;
    if (first) progress.step(first);
    return {
      onStep(title: string) {
        if (title === last) return;
        last = title;
        progress.step(title);
      },
      limitMs: pace.changeMs,
      late: `${name} still hasn't finished. Check the machine.`,
      awayMs: pace.awayMs,
    };
  }

  /** The machine as it answers now. */
  function reach(id: string): { link: Link; report: Report } {
    const { name } = known(id);
    const link = kept.get(id)?.link;
    if (!link) {
      throw new Problem(`${name} has to be set up again first.`, 409);
    }
    if (!link.isReady || !link.report) throw link.silent();
    return { link, report: link.report };
  }

  /** The same for what changes the machine. */
  function open(id: string): { link: Link; report: Report } {
    const { link, report } = reach(id);
    if (link.isCopied) {
      throw new Problem(`${copiedProblem(link.name)} ${copiedAdvice}`, 409);
    }
    const running = report.jobs.filter(
      ({ status, kind }) => status === "running" && !harmless.includes(kind),
    );
    const app = link.apps?.apps.find((one) =>
      running.some((job) => job.app === one.id),
    );
    if (app) {
      throw new Problem(
        `${app.about.name} is still being changed. Try again when that's done.`,
        409,
      );
    }
    if (running.length > 0) {
      throw new Problem(
        `${link.name} is still busy with another change. Try again when it's done.`,
        409,
      );
    }
    return { link, report };
  }

  /** For what a browser waits for. */
  const quick = (late: string) => ({
    limitMs: pace.quickMs,
    late,
    awayMs: pace.graceMs,
  });

  function join(
    keyHash: string,
    agentKey: string,
  ): { machineId: string } | { problem: string } {
    const invited = store.invitation(keyHash);
    if (invited) {
      const { machineId, name, expiresAt } = invited;
      // It was made while the clock was ahead, and nobody knows how long ago.
      if (expiresAt - now() > invitationMs + correctionMs) {
        return { problem: refusals.expired };
      }
      if (leaving.has(machineId)) {
        return { problem: beingRemoved(name).message };
      }
    }
    const result = store.join(keyHash, agentKey, now());
    if ("refusal" in result) return { problem: refusals[result.refusal] };
    const { machineId } = result;
    if (!machines.find(machineId)) {
      machines.add({ id: machineId, name: invited!.name });
    }
    keep(machines.find(machineId)!).renew();
    return { machineId };
  }

  const doorman: Doorman = {
    isOpen: () => started !== undefined && store.isInUse(now()),
    keys: options.keys,
    url: options.origin,
    join,
    keyOf: (id) => (machines.find(id) ? store.keyOf(id) : undefined),
    arrived(id, line, run) {
      const link = keep(machines.find(id)!);
      link.attach(line, run);
      return {
        hear: (message) => link.hear(line, message),
        left: () => link.detach(line),
      };
    },
  };

  /** Whether an app runs, and whether that can be news. Undefined while nobody can tell. */
  function lookAt(app: string): { isBack: boolean; at: number } | undefined {
    const { state } = running().den;
    let found: ReturnType<typeof state.find<"apps">>;
    try {
      found = state.find("apps", app);
    } catch {
      return undefined;
    }
    if (!found) return { isBack: false, at: 0 };
    const { driver, entry } = found;
    const connection = state
      .read()
      .connections.find(({ id }) => id === driver.id);
    // What it said before it went silent is old.
    if (connection?.state !== "connected") return undefined;
    return {
      isBack: entry.state === "running",
      at: Date.parse(connection.answeredAt ?? ""),
    };
  }

  async function waitUntil(
    isDone: () => boolean,
    ms: number,
    stop: AbortSignal,
  ): Promise<boolean> {
    const { signal } = running();
    const end = performance.now() + ms;
    while (!isDone()) {
      if (stop.aborted || performance.now() >= end) return false;
      await Bun.sleep(pace.lookMs);
      // The next den goes on from here, so this one leaves everything as it is.
      if (signal.aborted) await new Promise(() => {});
    }
    return true;
  }

  /** Waits until the machine is back and its apps run again. */
  async function finishRestart(
    link: Link,
    { bootId, apps }: Restarting,
    { done, drop }: Followed,
    progress: Progress,
  ): Promise<void> {
    const { name } = link;
    /**
     * The apps that were seen down since the restart began. The system that watches them can miss a quick
     * restart, and says for a while that they run although it has only not looked again.
     */
    const down = new Set<string>();
    const look = () => {
      for (const { id } of apps) {
        const seen = lookAt(id);
        if (seen && !seen.isBack) down.add(id);
      }
    };
    const isBack = () => {
      look();
      return link.isReady && link.report!.bootId !== bootId;
    };

    const stop = new AbortController();
    try {
      const back = waitUntil(
        isBack,
        pace.backMs,
        AbortSignal.any([stop.signal, link.gone]),
      );
      // The end of the request says little. Only its failure counts.
      const failed = done.then(() => new Promise<never>(() => {}));
      if (!(await Promise.race([back, failed]))) {
        throw new Problem(
          `${name} hasn't come back after the restart. Check the machine.`,
          504,
        );
      }
    } catch (error) {
      if (!isBack()) throw error;
    } finally {
      stop.abort();
      drop();
    }
    if (apps.length === 0) return;

    progress.step("Waiting until the apps run again");
    const backAt = Date.now();
    const missing = () => {
      look();
      return apps.filter(({ id }) => {
        const seen = lookAt(id);
        if (!seen?.isBack) return true;
        return !down.has(id) && seen.at < backAt + pace.staleMs;
      });
    };
    if (await waitUntil(() => missing().length === 0, pace.appsMs, link.gone))
      return;
    const names = missing().map((app) => app.name);
    if (names.length === 0) return;
    throw new PartlyDone(
      restartedWithout(name, names),
      names.length === 1
        ? "Open the app to see why."
        : "Open the apps to see why.",
    );
  }

  /** A den that ran on the machine, or was replaced meanwhile, couldn't see the end. */
  function resumeRestart(link: Link, note: Restarting): void {
    if (note.apps.length === 0) {
      store.clearRestarting(link.id, note.job);
      return;
    }
    startOperation(
      link,
      "check",
      `Check the apps on ${link.name}`,
      20 * minute,
      async (progress) => {
        progress.step(`Waiting for ${link.name}`);
        const followed = link.follow(note.job, {
          limitMs: pace.changeMs,
          late: `${link.name} still hasn't restarted. Check the machine.`,
          awayMs: pace.awayMs,
        });
        try {
          await finishRestart(link, note, followed, progress);
        } finally {
          store.clearRestarting(link.id, note.job);
        }
      },
    );
  }

  const care: MachineCare = {
    start(den, signal) {
      started = { den, signal };
      let isLost = false;
      if (store.machines().length > 0) {
        try {
          // This can also find that every machine starts over.
          options.keys();
        } catch (error) {
          isLost = true;
          // Everything else still works, and whoever adds a machine reads the same.
          logError("No machine can connect", error);
        }
      }
      const rows = store.machines();
      for (const { id, name, agentKey, restarting } of rows) {
        machines.add({ id, name });
        if (isLost || !agentKey) machines.setCanSetUpAgain(id, true);
        if (!agentKey) continue;
        const link = keep({ id, name });
        if (restarting) resumeRestart(link, restarting);
      }
    },

    invite(wanted) {
      running();
      const { machineId, name } =
        "id" in wanted ? listed(wanted.id) : checkName(wanted.name);
      if (leaving.has(machineId)) throw beingRemoved(name);
      const { publicKey } = options.keys();
      const key = oneTimeKey();
      hideInLog([key]);
      const expiresAt = now() + invitationMs;
      store.invite(hashOf(key), { machineId, name, expiresAt }, now());
      const { origin } = options;
      const script = `${origin}/agent/install.sh`;
      return {
        machineId,
        name,
        command: `curl -fsSL ${script} | sh -s -- ${origin} ${key}.${publicKey}`,
        expiresAt: new Date(expiresAt).toISOString(),
      };
    },

    async findUpdates(id) {
      const { link } = reach(id);
      await link.request(
        { kind: "report", findUpdates: true },
        quick(
          `${link.name} is still looking for updates. Look here again in a few minutes.`,
        ),
      ).done;
    },

    downloadUpdate: change(async (id, seen: string, progress: Progress) => {
      const { link, report } = open(id);
      if (report.updates?.available?.id !== seen) throw anotherUpdate();
      await send(link, progress, "Looking for updates", {
        kind: "download-update",
        seen,
      });
    }),

    restart: change(
      async (
        id,
        seen: string,
        wanted: string[],
        progress: Progress,
        update?: string,
      ) => {
        const { link, report } = open(id);
        const { name } = link;
        if (update && report.updates?.available?.id !== update) {
          throw anotherUpdate();
        }
        if (report.bootId !== seen) {
          throw new Problem(
            `${name} has restarted since you looked. Look at it and try again.`,
            409,
          );
        }
        const { apps, operations } = running().den.state.read();
        const up = apps.filter((app) => app.machineId === id && isUp(app));
        const agreed = new Set(wanted);
        if (
          up.length !== agreed.size ||
          !up.every((app) => agreed.has(app.id))
        ) {
          throw new Problem(
            `Other apps run on ${name} by now. Look at them and try again.`,
            409,
          );
        }
        // Two changes of the machine itself can't run at once, because they have the same target.
        const other = operations.find(
          ({ status, target }) =>
            status === "running" &&
            target.kind !== "machine" &&
            target.id.startsWith(`${id}/`),
        );
        if (other) {
          throw new Problem(
            `"${other.title}" is still running. Try again when it's done.`,
            409,
          );
        }

        if (update) {
          // When this fails, nothing has stopped.
          await send(link, progress, "Getting the new version ready", {
            kind: "install-update",
            seen: update,
          });
        }
        progress.step("Waiting until it's back", {
          restartsDen: options.ownBootId === seen,
        });
        const note = {
          bootId: seen,
          job: randomUUID(),
          apps: up.map(({ id, name }) => ({ id, name })),
        };
        // The restart can end this den, so the next one has to know before.
        store.setRestarting(id, note);
        try {
          const followed = link.request(
            { kind: "restart", bootId: seen },
            {
              limitMs: pace.changeMs,
              late: `${name} still hasn't restarted. Check the machine.`,
              awayMs: pace.awayMs,
            },
            note.job,
          );
          await finishRestart(link, note, followed, progress);
        } finally {
          store.clearRestarting(id, note.job);
        }
      },
    ),

    async testDisk(id, disk, length) {
      const { link, report } = open(id);
      const found = report.disks.find((one) => one.id === disk);
      if (!found) {
        throw new Problem(`This disk isn't in ${link.name} anymore.`, 404);
      }
      if (!found.canTest) {
        throw new Problem(`Disk ${found.name} can't test itself.`, 409);
      }
      if (found.selfTest?.progress !== undefined) {
        throw new Problem(
          `Disk ${found.name} is still being tested. Try again when that's done.`,
          409,
        );
      }
      await link.request(
        { kind: "test-disk", disk, length },
        quick(
          `${link.name} hasn't said whether the test began. Look at the disk in a few minutes.`,
        ),
      ).done;
    },

    goBack: change(async (id, seen: string, progress: Progress) => {
      const { link, report } = open(id);
      if (report.previous?.id !== seen) {
        throw new Problem(
          "The previous system is another one by now. Look at it and try again.",
          409,
        );
      }
      await send(link, progress, "Getting the previous system ready", {
        kind: "go-back",
        seen,
      });
    }),

    switchTo: change(async (id, version: string, progress: Progress) => {
      const { link, report } = open(id);
      if (!report.updates?.versions?.includes(version)) {
        throw new Problem(
          `The version of ${describeVersion(version)} isn't there anymore. Choose another one.`,
          409,
        );
      }
      const step = `Looking for the version of ${describeVersion(version)}`;
      await send(link, progress, step, { kind: "switch-system", version });
    }),

    installUpdates: change(async (id, seen: string, progress: Progress) => {
      const { link, report } = open(id);
      const { debian } = report.updates ?? {};
      if (!debian?.canInstall) {
        throw new Problem(
          `SnakeDen can't install the updates of ${link.name}.`,
          409,
        );
      }
      if (debian.id !== seen) {
        throw new Problem(
          `${link.name} has other updates by now. Look at them and try again.`,
          409,
        );
      }
      await send(link, progress, "Looking for updates", {
        kind: "install-update",
        seen,
      });
    }),

    resumeUpdates: change(async (id, progress: Progress) => {
      const { link } = open(id);
      await send(link, progress, "Looking for updates", {
        kind: "resume-updates",
      });
    }),

    async showFile(id, file) {
      const { link, report } = reach(id);
      const known = report.changedFiles?.files.find((one) => one.id === file);
      if (!known) throw new Problem("This file is as before again.", 404);
      const { diff } = await link.ask(
        { kind: "show-file", file },
        "file-change",
        quick(`${link.name} hasn't answered. Try again.`),
      );
      return diff;
    },

    updateAgent: change(async (id, progress: Progress) => {
      const { link, report } = open(id);
      const program = findRelease(report);
      if (!program) {
        throw new Problem(
          `SnakeDen's program on ${link.name} is up to date.`,
          409,
        );
      }
      await send(link, progress, "Downloading the new version", {
        kind: "update-agent",
        program,
      });
    }),

    remove: change(async (id, progress: Progress) => {
      const machine = known(id);
      leaving.add(id);
      try {
        const link = kept.get(id)?.link;
        // One without a link has no key anymore, and nobody knows what is left on it.
        const hasLeft = link ? await leave(link, progress) : false;
        progress.step(
          hasLeft
            ? "Taking it off the list"
            : "Taking it off the list. SnakeDen's program stays on it",
        );
        forget(machine);
      } finally {
        leaving.delete(id);
      }
    }),

    renewRepoToken(token) {
      const { repo } = options.access ?? {};
      if (!repo) return;
      repo.token = token;
      for (const { link } of kept.values()) link.giveAccess();
    },

    ownMachine: () =>
      [...kept].find(
        ([, { link }]) =>
          options.ownBootId !== undefined &&
          link.report?.bootId === options.ownBootId,
      )?.[0],

    trusted: () =>
      store
        .machines()
        .flatMap(({ id, name, agentKey }) =>
          agentKey ? [{ id, name, agentKey }] : [],
        ),

    trustHome(den, uses) {
      home = den && { den, uses };
      for (const { link } of kept.values()) link.introduce();
    },

    whenRemoved(listener) {
      tellRemoved = listener;
    },

    follow(wanted) {
      const ids = new Set(wanted.map(({ id }) => id));
      for (const machine of [...machines.entries]) {
        if (!ids.has(machine.id)) forget(machine);
      }
      for (const { id, name, agentKey } of wanted) {
        if (store.keyOf(id) !== agentKey) {
          const before = machines.find(id);
          if (before) forget(before);
          store.admit({ id, name, agentKey }, now());
        }
        if (!machines.find(id)) machines.add({ id, name });
        keep(machines.find(id)!);
      }
    },

    expel(id) {
      const machine = known(id);
      endings.get(id)?.reject(new Problem(`${machine.name} was removed.`, 409));
      endings.delete(id);
      forget(machine);
    },
  };

  function known(id: string): MachineEntry {
    const machine = machines.find(id);
    if (!machine) {
      throw new Problem("This machine doesn't exist anymore.", 404);
    }
    return machine;
  }

  function cutOff(id: string): void {
    const last = kept.get(id);
    kept.delete(id);
    last?.takeOut();
    last?.link.end();
  }

  function forget(machine: MachineEntry): void {
    const { id } = machine;
    // Someone else was faster, and another machine may have the name by now.
    if (machines.find(id) !== machine) return;
    store.remove(id);
    cutOff(id);
    machines.remove(id);
    tellRemoved(id);
  }

  /** Whether the machine has confirmed that it's clean. Nothing that it answers can keep it in the list. */
  async function leave(link: Link, progress: Progress): Promise<boolean> {
    // Nobody knows which of two copies would leave.
    if (!link.isReady || link.isCopied) return false;
    progress.step(`Asking ${link.name} to remove SnakeDen's program`);
    try {
      await link.request(
        { kind: "leave" },
        { limitMs: pace.leaveMs, late: "", awayMs: pace.graceMs },
      ).done;
      return true;
    } catch (error) {
      if (!(error instanceof Problem)) throw error;
      return false;
    }
  }

  const send = (
    link: Link,
    progress: Progress,
    step: string,
    request: Request,
  ) => link.request(request, changing(link, progress, step)).done;

  function listed(id: string) {
    return { machineId: id, name: known(id).name };
  }

  function checkName(text: string) {
    const name = text.trim();
    const machineId = machineIdOf(name);
    if (name === "") throw new Problem("Give the machine a name.", 400);
    if (name.length > longestName) {
      throw new Problem(
        `The name can have ${longestName} characters at most.`,
        400,
      );
    }
    if (/[\p{Cc}\p{Cf}]/u.test(name) || !name.isWellFormed()) {
      throw new Problem("The name has characters that can't be shown.", 400);
    }
    if (machineId === "") {
      throw new Problem("The name needs a letter from A to Z or a digit.", 400);
    }
    const isTaken = machines.entries.some(
      (one) =>
        one.id === machineId || one.name.toLowerCase() === name.toLowerCase(),
    );
    if (isTaken) {
      throw new Problem(
        `Another machine is already called ${name}. Choose another name.`,
        409,
      );
    }
    return { machineId, name };
  }

  return { care, doorman };
}

const beingRemoved = (name: string) =>
  new Problem(`${name} is being removed. Try again when that's done.`, 409);

/** A program could take one that starts with a dash for an option. */
function oneTimeKey(): string {
  for (;;) {
    const key = randomBytes(32).toString("base64url");
    if (!key.startsWith("-")) return key;
  }
}
