import { randomBytes, randomUUID } from "node:crypto";
import type { AppsHost } from "../../core/apps-host.ts";
import { restartedWithout } from "../../core/change-words.ts";
import type { Den } from "../../core/den.ts";
import { PartlyDone, Problem, type Progress } from "../../core/drivers.ts";
import { hideInLog, logError } from "../../core/log.ts";
import {
  type Invitation,
  isUp,
  type MachineCare,
} from "../../core/machine-care.ts";
import {
  type MachineConfig,
  machineIdOf,
  type MachineList,
} from "../../core/machine-list.ts";
import {
  type DenMessage,
  type Job,
  parseKomodoAccess,
  type Report,
  type Request,
  type RequestKind,
} from "../../helper/protocol.ts";
import { hashOf, type KeyPair } from "../../helper/seal.ts";
import type { Doorman } from "./door.ts";
import { copiedAdvice } from "./alerts.ts";
import { copiedProblem, helperDriver } from "./driver.ts";
import { keepKomodoEqual } from "./komodo-updates.ts";
import { type Followed, type Line, Link } from "./link.ts";
import type { Pace } from "./pace.ts";
import type { FindRelease } from "./releases.ts";
import type { MachineStore, Refusal, Restarting } from "./store.ts";

const minute = 60_000;
const invitationMs = 30 * minute;
/** The clock of the den may be corrected by this much while a command waits. */
const correctionMs = 5 * minute;
const longestName = 60;
const noAppsHost = "SnakeDen isn't connected to Komodo. Set that up first.";

export type CareOptions = {
  store: MachineStore;
  /** Makes the keys of the den when there are none. */
  keys: () => KeyPair;
  /** Where machines reach the den, without a path. */
  origin: string;
  machines: MachineList;
  /** Missing when machines that join can't run apps. */
  appsHost?: AppsHost;
  findRelease: FindRelease;
  /** Names this run of the machine that the den is on. */
  ownBootId?: string;
  pace: Pace;
  /** In milliseconds. Only tests set another clock. */
  now: () => number;
};

const refusals: Record<Refusal, string> = {
  unknown: "This command doesn't work anymore. Get a new one in SnakeDen.",
  expired: "This command is too old. Get a new one in SnakeDen.",
  used: "Another machine has used this command. Get a new one in SnakeDen. If that machine isn't yours, remove it there.",
  "key-taken":
    "This machine is in SnakeDen under another name. Remove that one first.",
};

/** What a job that another den began is called. Requests without an entry end soon. */
const jobs: Partial<Record<RequestKind, { title: string; timeoutMs: number }>> =
  {
    "install-updates": { title: "Install updates on", timeoutMs: 45 * minute },
    "go-back": {
      title: "Go back to the previous system on",
      timeoutMs: 15 * minute,
    },
    "update-helper": {
      title: "Update SnakeDen's program on",
      timeoutMs: 10 * minute,
    },
    "update-periphery": { title: "Update Komodo on", timeoutMs: 30 * minute },
  };

export function helperCare(options: CareOptions): {
  care: MachineCare;
  doorman: Doorman;
  updatesKomodo: (machineId: string) => boolean;
} {
  const { store, machines, appsHost, findRelease, pace, now } = options;
  type Kept = { link: Link; takeOut: () => void };
  const kept = new Map<string, Kept>();
  /** The machines that are being taken out. One that is there twice is taken out in two ways. */
  const leaving: string[] = [];
  /** What prepares a place for the apps of a machine now. It never rejects. */
  const preparing = new Map<string, Promise<void>>();
  /** Ends the changes on a machine when it's expelled. */
  const endings = new Map<string, PromiseWithResolvers<never>>();
  let started: { den: Den; signal: AbortSignal } | undefined;

  const running = () => {
    if (!started) throw new Error("The den hasn't started yet.");
    return started;
  };

  /** Only these can have a helper, also when an older file said something else. */
  const eligible = (id: string) => {
    const machine = machines.find(id);
    return machine?.system === "debian" ? machine : undefined;
  };

  function keep({ id, name }: MachineConfig): Link {
    const known = kept.get(id);
    if (known) return known.link;
    const { den, signal } = running();
    const link = new Link(id, name, pace, signal);
    const onAnswer = (answers: boolean) => {
      const machine = machines.find(id);
      // Telling everybody about a change makes the drivers read again, so only real ones count.
      if (!machine || !!machine.canGetHelper !== answers) return;
      machines.update(id, {
        name,
        canGetHelper: answers ? undefined : true,
      });
    };
    const takeOut = den.addDriver(
      helperDriver(link, findRelease, pace, onAnswer),
    );
    kept.set(id, { link, takeOut });
    let reportsWithoutApps = 0;
    link.listen((event) => {
      const machine = machines.find(id);
      const { machines: shown, connections } = den.state.read();
      // While the system that runs the apps is silent, nobody can tell.
      const isKnown = connections.every(
        (one) => one.id.startsWith("helper:") || one.state === "connected",
      );
      if (event !== "report" || !machine?.joined || !isKnown) return;
      const hasApps = shown
        .find((one) => one.id === id)
        ?.capabilities.includes("apps");
      // Right after it has joined, they take a moment.
      reportsWithoutApps = hasApps ? 0 : reportsWithoutApps + 1;
      const canGetApps = reportsWithoutApps > 3 ? true : undefined;
      if (machine.canGetApps !== canGetApps)
        machines.update(id, { canGetApps });
    });
    // Only a den that has just started can meet a job that it doesn't know.
    const stop = link.listen((event) => {
      if (event !== "report") return;
      stop();
      const job = link.report!.jobs.findLast(
        ({ status, kind }) => status === "running" && jobs[kind],
      );
      if (job && isInterrupted(id, job)) takeOver(link, job);
    });
    return link;
  }

  /** Whether a den before this one began it. A machine could make up any other. */
  function isInterrupted(id: string, { kind }: Job): boolean {
    const [last] = running().den.operations.page({
      targetKind: "machine",
      targetId: id,
    }).operations;
    return last?.status === "interrupted" && last.action === kind;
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
    if (kind === "update-periphery") {
      void updateKomodo(link, run);
      return;
    }
    const { title, timeoutMs } = jobs[kind]!;
    startOperation(link, kind, `${title} ${link.name}`, timeoutMs, run);
  }

  /** Nobody asked for this, so only an alert tells about a failure. */
  function updateKomodo(
    link: Link,
    run: (progress: Progress) => Promise<void>,
  ): Promise<"updated" | "failed" | "busy"> {
    const kind = "update-periphery";
    const { title, timeoutMs } = jobs[kind]!;
    const { promise, resolve } = Promise.withResolvers<
      "updated" | "failed" | "busy"
    >();
    const hasStarted = startOperation(
      link,
      kind,
      `${title} ${link.name}`,
      timeoutMs,
      async (progress) => {
        const before = link.report?.periphery;
        link.isUpdating = true;
        try {
          await run(progress);
          // The last report came before the end of the change.
          if (before && link.report?.periphery === before) {
            throw new Problem(
              `Komodo told ${link.name} an older version than SnakeDen. Check that KOMODO_HOST in Komodo leads to the same Komodo.`,
            );
          }
          link.setStuck(undefined);
          resolve("updated");
        } catch (error) {
          link.setStuck(before);
          resolve("failed");
          throw error;
        } finally {
          link.isUpdating = false;
        }
      },
      true,
    );
    if (!hasStarted) resolve("busy");
    return promise;
  }

  function startOperation(
    { id, name }: Link,
    action: string,
    title: string,
    timeoutMs: number,
    run: (progress: Progress) => Promise<void>,
    automatic?: true,
  ): boolean {
    const target = { kind: "machine" as const, id, name };
    try {
      running().den.operations.start(
        { title, action, target, timeoutMs, automatic },
        (progress) => unlessExpelled(id, run(progress)),
      );
      return true;
    } catch (error) {
      // Another change on this machine is already shown.
      if (!(error instanceof Problem)) throw error;
      return false;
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
    const machine = machines.find(id);
    if (!machine) {
      throw new Problem("This machine doesn't exist anymore.", 404);
    }
    const link = kept.get(id)?.link;
    if (!link) {
      throw new Problem(
        `${machine.name} isn't set up for this yet. Set it up first.`,
        409,
      );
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
    const isBusy = report.jobs.some(
      ({ status, kind }) =>
        status === "running" && kind !== "report" && kind !== "test-disk",
    );
    if (isBusy) {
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
    helperKey: string,
  ): { machineId: string } | { problem: string } {
    const invited = store.invitation(keyHash);
    if (invited) {
      const { machineId, name, expiresAt } = invited;
      // It was made while the clock was ahead, and nobody knows how long ago.
      if (expiresAt - now() > invitationMs + correctionMs) {
        return { problem: refusals.expired };
      }
      const listed = machines.find(machineId);
      if (leaving.includes(machineId)) {
        return { problem: beingRemoved(listed?.name ?? machineId).message };
      }
      if (listed ? !eligible(machineId) : name === null) {
        return { problem: refusals.unknown };
      }
    }
    const result = store.join(keyHash, helperKey, now());
    if ("refusal" in result) return { problem: refusals[result.refusal] };
    const { machineId } = result;
    const machine = machines.find(machineId);
    if (!machine) machines.add(joinedMachine(machineId, invited!.name!));
    keep(machines.find(machineId)!).renew();
    return { machineId };
  }

  /** One after the other, so that whoever takes the machine out can wait for the last. */
  function welcomeNext(...args: Parameters<typeof welcome>): void {
    const [{ id, name }] = args;
    const work = (preparing.get(id) ?? Promise.resolve())
      .then(() => welcome(...args))
      .catch((error) => logError(`Couldn't welcome ${name}`, error))
      .then(() => {
        if (preparing.get(id) === work) preparing.delete(id);
      });
    preparing.set(id, work);
  }

  /** Tells a machine that has just joined what it needs for apps. */
  async function welcome(
    machine: MachineConfig,
    line: Line,
    peripheryKey: string | undefined,
  ): Promise<void> {
    const { id, name, joined } = machine;
    const message: Extract<DenMessage, { type: "joined" }> = {
      type: "joined",
      name,
    };
    // It may have been taken out while it waited.
    if (machines.find(id) !== machine) return;
    // One from the machine list runs its apps already.
    if (joined && !peripheryKey) {
      // Komodo would wait for it, and then call it offline.
      message.problem = "The machine said that it can't run apps.";
    } else if (joined && peripheryKey) {
      try {
        if (!appsHost) throw new Problem(noAppsHost);
        message.access = parseKomodoAccess(
          await appsHost.prepare(id, peripheryKey),
        );
        // The drivers can find its apps from now on.
        if (machines.find(id) === machine) {
          const { canGetHelper } = machine;
          machines.update(id, { name, canGetHelper });
        }
      } catch (error) {
        if (!(error instanceof Problem)) {
          logError(`Couldn't prepare ${name} for apps`, error);
        }
        message.problem = (
          error instanceof Problem
            ? error.message
            : "Something unexpected went wrong. The log of SnakeDen has the details."
        ).slice(0, 500);
      }
    }
    line.send(message);
  }

  const doorman: Doorman = {
    isOpen: () => started !== undefined && store.isInUse(now()),
    keys: options.keys,
    url: options.origin,
    join,
    keyOf: (id) => (eligible(id) ? store.keyOf(id) : undefined),
    arrived(id, line, how) {
      const machine = machines.find(id)!;
      const link = keep(machine);
      link.attach(line, "run" in how ? how.run : undefined);
      if (!("run" in how)) welcomeNext(machine, line, how.peripheryKey);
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
      store.setRestarting(link.id, null);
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
          store.setRestarting(link.id, null);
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
      for (const { id, name } of rows) {
        // A name in the file wins, and a machine that was taken out of the file stays out.
        if (!machines.find(id) && name !== null) {
          machines.add(joinedMachine(id, name));
        }
      }
      const withHelper = new Set(
        rows.filter(({ helperKey }) => helperKey).map(({ id }) => id),
      );
      for (const { id, name, system } of [...machines.entries]) {
        if (system === "debian" && (isLost || !withHelper.has(id))) {
          machines.update(id, { name, canGetHelper: true });
        }
      }
      for (const { id, restarting } of rows) {
        const machine = eligible(id);
        if (!machine || !withHelper.has(id)) continue;
        const link = keep(machine);
        if (restarting) resumeRestart(link, restarting);
      }
      if (!appsHost) return;
      void keepKomodoEqual(
        {
          den,
          appsHost,
          links: () => [...kept.values()].map(({ link }) => link),
          isFree: ({ id }) =>
            !leaving.includes(id) &&
            !preparing.has(id) &&
            machines.find(id)?.joined === true,
          update: (link) =>
            updateKomodo(
              link,
              (progress) =>
                link.request(
                  { kind: "update-periphery" },
                  {
                    ...changing(
                      link,
                      progress,
                      "Asking Komodo for its version",
                    ),
                    // Others wait for the end of this.
                    limitMs: pace.updateMs,
                    awayMs: pace.updateAwayMs,
                  },
                ).done,
            ),
          pace,
        },
        signal,
      );
    },

    async invite(wanted) {
      running();
      const { machineId, name, isNew } =
        "id" in wanted ? listed(wanted.id) : checkName(wanted.name);
      if (leaving.includes(machineId)) throw beingRemoved(name);
      const { publicKey } = options.keys();
      const key = oneTimeKey();
      hideInLog([key]);
      const expiresAt = now() + invitationMs;
      store.invite(
        hashOf(key),
        { machineId, name: isNew ? name : null, expiresAt },
        now(),
      );
      const { origin } = options;
      const script = `${origin}/helper/install.sh`;
      const invitation: Invitation = {
        machineId,
        name,
        command: `(curl -fsSL ${script} || wget -qO- ${script}) | sh -s -- ${origin} ${key}.${publicKey}`,
        expiresAt: new Date(expiresAt).toISOString(),
      };
      const appsProblem = isNew ? await findAppsProblem() : undefined;
      return appsProblem ? { ...invitation, appsProblem } : invitation;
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

    installUpdates: change(async (id, seen: string, progress: Progress) => {
      const { link, report } = open(id);
      if (report.updates?.id !== seen) {
        throw new Problem(
          "There are other updates by now. Look at them and try again.",
          409,
        );
      }
      await send(link, progress, "Looking for updates", {
        kind: "install-updates",
        seen,
      });
    }),

    restart: change(
      async (id, seen: string, wanted: string[], progress: Progress) => {
        const { link, report } = open(id);
        const { name } = link;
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
          store.setRestarting(id, null);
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

    updateHelper: change(async (id, progress: Progress) => {
      const { link, report } = open(id);
      const program = findRelease(report);
      if (!program) {
        throw new Problem(
          `SnakeDen's program on ${link.name} is up to date.`,
          409,
        );
      }
      await send(link, progress, "Downloading the new version", {
        kind: "update-helper",
        program,
      });
    }),

    remove: change(async (id, progress: Progress) => {
      const machine = joinedOne(id);
      const { name } = machine;
      leaving.push(id);
      try {
        const link = kept.get(id)?.link;
        // One without a link was locked out, and nobody knows what is left on it.
        const hasLeft = link ? await leave(link, progress) : false;
        progress.step(
          hasLeft
            ? "Taking it off the list"
            : "Taking it off the list. SnakeDen's program stays on it",
        );
        const left = await takeOut(machine).catch((error: Problem) => {
          throw new Problem(`${name} is still in the list. ${error.message}`);
        });
        if (left) progress.step(left);
        forget(machine);
      } finally {
        leaving.splice(leaving.indexOf(id), 1);
      }
    }),

    async expel(id) {
      const machine = joinedOne(id);
      const { name } = machine;
      // Nothing that can fail or take long may come before this.
      store.revoke(id);
      cutOff(id);
      endings.get(id)?.reject(new Problem(`${name} was removed.`, 409));
      endings.delete(id);
      leaving.push(id);
      try {
        const left = await takeOut(machine);
        forget(machine);
        return left;
      } catch (error) {
        if (!(error instanceof Problem)) throw error;
        if (machines.find(id) === machine) {
          machines.update(id, { name, canGetHelper: true });
        }
        throw new Problem(
          `${name} is locked out, but still in the list. ${error.message} Remove it again afterwards.`,
        );
      } finally {
        leaving.splice(leaving.indexOf(id), 1);
      }
    },
  };

  function joinedOne(id: string): MachineConfig {
    const machine = machines.find(id);
    if (!machine) {
      throw new Problem("This machine doesn't exist anymore.", 404);
    }
    if (!machine.joined) {
      throw new Problem(
        `${machine.name} is in the machine list file. Take it out there and restart SnakeDen.`,
        409,
      );
    }
    return machine;
  }

  /** Takes the machine out of the system that runs the apps. The answer says what stays there. */
  async function takeOut({
    id,
    name,
    komodoServer,
  }: MachineConfig): Promise<string | undefined> {
    // Otherwise a machine that has just joined would get its place after this.
    await preparing.get(id);
    try {
      const left = await appsHost?.remove(komodoServer);
      return left === "stays"
        ? `${name} stays in Komodo, because SnakeDen didn't add it there. Remove it there too.`
        : undefined;
    } catch (error) {
      if (error instanceof Problem) throw error;
      logError(`Couldn't take out ${name}`, error);
      throw new Problem("Look at the server log.");
    }
  }

  function cutOff(id: string): void {
    const last = kept.get(id);
    kept.delete(id);
    last?.takeOut();
    last?.link.end();
  }

  function forget(machine: MachineConfig): void {
    const { id } = machine;
    // Someone else was faster, and another machine may have the name by now.
    if (machines.find(id) !== machine) return;
    store.remove(id);
    cutOff(id);
    machines.remove(id);
  }

  /** Whether the machine has confirmed that it's clean. Nothing that it answers can keep it in the list. */
  async function leave(link: Link, progress: Progress): Promise<boolean> {
    if (link.hasLeft) return true;
    // Nobody knows which of two copies would leave.
    if (!link.isReady || link.isCopied) return false;
    progress.step(`Asking ${link.name} to remove SnakeDen's program`);
    try {
      await link.request(
        { kind: "leave" },
        { limitMs: pace.leaveMs, late: "", awayMs: pace.graceMs },
      ).done;
      link.hasLeft = true;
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
    const machine = eligible(id);
    if (!machine) {
      throw machines.find(id)
        ? new Problem(`${machines.find(id)!.name} can't be set up here.`, 409)
        : new Problem("This machine doesn't exist anymore.", 404);
    }
    return {
      machineId: id,
      name: machine.name,
      isNew: machine.joined === true,
    };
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
        one.id === machineId ||
        one.name.toLowerCase() === name.toLowerCase() ||
        machineIdOf(one.komodoServer) === machineId,
    );
    if (isTaken) {
      throw new Problem(
        `Another machine is already called ${name}. Choose another name.`,
        409,
      );
    }
    return { machineId, name, isNew: true };
  }

  async function findAppsProblem(): Promise<string | undefined> {
    if (!appsHost) return noAppsHost;
    try {
      return await appsHost.problem();
    } catch (error) {
      if (error instanceof Problem) return error.message;
      logError("Couldn't check whether a new machine can run apps", error);
      return "Something unexpected went wrong. The server log has the details.";
    }
  }

  return {
    care,
    doorman,
    updatesKomodo(id) {
      const link = kept.get(id)?.link;
      return (
        machines.find(id)?.joined === true &&
        link?.isReady === true &&
        link.report?.periphery !== undefined
      );
    },
  };
}

const beingRemoved = (name: string) =>
  new Problem(`${name} is being removed. Try again when that's done.`, 409);

const joinedMachine = (id: string, name: string): MachineConfig => ({
  id,
  name,
  system: "debian",
  komodoServer: id,
  joined: true,
});

/** A program could take one that starts with a dash for an option. */
function oneTimeKey(): string {
  for (;;) {
    const key = randomBytes(32).toString("base64url");
    if (!key.startsWith("-")) return key;
  }
}
