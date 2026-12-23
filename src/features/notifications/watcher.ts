import type {
  Alert,
  Automation,
  Connection,
  DenState,
  Machine,
  Operation,
} from "../../core/types.ts";
import { describeChange, lowerFirst } from "../../core/change-words.ts";
import { lostTitle } from "../../core/connection-list.ts";
import { type Entry, type Inbox, isWorse, type NewEntry } from "./inbox.ts";
import { lostHome } from "./shared.ts";

const second = 1000;
const minute = 60 * second;

/** Power and internet at home come and go, so a short outage is nobody's business. */
const outageMs = 3 * minute;
/** After a machine comes back or an app was changed, what is wrong there needs a moment to count. */
const settleMs = 3 * minute;
/** Hides alerts that come and go, and those that arrive just before their machine counts as offline. */
const alertMs = 30 * second;
/** A problem that keeps coming back counts after this long, however short each time is. */
const unsteadyMs = 15 * minute;
/** One that comes back this soon after its end must stay away for `steadyMs` to be over again. */
const returnMs = 30 * minute;
const steadyMs = 10 * minute;
const longOperationMs = 2 * minute;
/** Whoever started it has likely seen a failure that came sooner. */
const noticedMs = 30 * second;
const newsMs = 24 * 60 * minute;
/** The clocks of the den and of what it reads from can differ by this much. */
const clocksMs = minute;

/** Something that is wrong now, and for how long it must be before it counts. */
type Problem = Omit<NewEntry, "at"> & {
  holdMs: number;
};

/**
 * Turns the live state into entries of the inbox. It looks at the state every few seconds, compares
 * it with the problems that the inbox has as open, and waits until a difference has lasted. The
 * inbox is on disk, so after a restart only real changes are news.
 */
export class Watcher {
  /** Since when a difference between the state and the inbox exists, by key. */
  private readonly since = new Map<string, number>();
  /** Until when nothing on a machine or about an app counts, by the id of either. */
  private readonly settling = new Map<string, number>();
  /** Since when a problem that isn't in the inbox comes and goes, without a long break, by key. */
  private readonly unsteady = new Map<string, { from: number; last: number }>();
  /** The automations that ran at the last look. */
  private readonly ran = new Set<string>();
  private lookedAt = 0;

  constructor(
    private readonly inbox: Inbox,
    /** The newest runs of an automation that were started here. The state soon drops them. */
    private readonly runsHere: (automationId: string) => Operation[],
  ) {}

  look(state: Readonly<DenState>, now: number): void {
    // Someone set the clock, or the computer slept. Nobody knows how long anything has lasted then.
    if (now < this.lookedAt || now - this.lookedAt > minute) {
      this.since.clear();
      this.settling.clear();
      this.unsteady.clear();
    }
    this.lookedAt = now;

    const open = new Map(
      this.inbox.openProblems().map((entry) => [entry.key, entry]),
    );
    const atHome = new Set(open.has(homeKey) ? homeOf(state)?.machines : []);
    for (const { id, online } of state.machines) {
      const key = atHome.has(id) ? homeKey : machineKey(id);
      // Only from its return on. Its entry can stay open much longer, until the machine is steady.
      const isBack = online && open.has(key) && !this.since.has(key);
      if (online === false || isBack) {
        this.settling.set(id, now + settleMs);
      }
    }
    for (const { status, target, finishedAt = "" } of state.operations) {
      if (target.kind !== "app") continue;
      // A quick change can start and end between two looks.
      const end = status === "running" ? now : Date.parse(finishedAt);
      const until = Math.max(this.settling.get(target.id) ?? 0, end + settleMs);
      if (end <= now) this.settling.set(target.id, until);
    }

    const problems = this.problems(state, now);
    const differences = new Set<string>();
    const lasts = (key: string, ms: number): boolean => {
      differences.add(key);
      if (!this.since.has(key)) this.since.set(key, now);
      return now - this.since.get(key)! >= ms;
    };

    for (const [key, { holdMs, ...problem }] of problems) {
      const entry = open.get(key);
      const { isUntold, ...told } = problem;
      if (!entry) {
        const isUnsteady = this.isUnsteady(key, now);
        if (lasts(key, holdMs) || isUnsteady) {
          this.inbox.save(
            { ...problem, at: this.since.get(key)! },
            isUntold ? "none" : "loud",
          );
          // The opposite change starts to count from its own beginning.
          this.since.delete(key);
          this.unsteady.delete(key);
        }
      } else if (isWorse(problem.level, entry.level)) {
        this.inbox.save({ ...told, at: now }, "loud");
      } else if (
        problem.title !== entry.title ||
        problem.text !== entry.text ||
        problem.level !== entry.level
      ) {
        this.inbox.save(
          { ...told, isUntold: entry.isUntold, at: Date.parse(entry.at) },
          "none",
        );
      }
    }
    for (const [key, entry] of open) {
      if (problems.has(key) || !this.canTell(entry, state, now)) continue;
      if (lasts(key, this.hasReturned(entry) ? steadyMs : alertMs)) {
        this.resolve(entry, state, now);
        this.since.delete(key);
      }
    }
    for (const key of this.since.keys()) {
      if (!differences.has(key)) this.since.delete(key);
    }
    for (const [key, { last }] of this.unsteady) {
      if (now - last >= settleMs) this.unsteady.delete(key);
    }

    for (const operation of state.operations) this.report(operation, now);
    for (const automation of state.automations) this.reportRun(automation, now);
  }

  /** The problems that count now, by key. */
  private problems(
    state: Readonly<DenState>,
    now: number,
  ): Map<string, Problem> {
    const { machines, connections, alerts, operations } = state;
    const offline = machines.filter(({ online }) => online === false);
    const isHomeGone = homeIsGone(state);
    const atHome = new Set(isHomeGone ? homeOf(state)!.machines : []);
    const problems = [
      ...(isHomeGone ? [homeProblem()] : []),
      ...lostHomeProblem(state),
      ...offline.filter(({ id }) => !atHome.has(id)).map(machineProblem),
      ...connections
        .filter(
          ({ id, state }) =>
            state !== "connected" &&
            !this.isSettling(machineOf(id, machines), now),
        )
        .flatMap((connection) => this.connectionProblem(connection, machines)),
      ...alerts
        .filter(
          ({ machineId, appId }) =>
            !this.isSettling(machineId, now) && !this.isSettling(appId, now),
        )
        .map((alert) => ({
          ...alertProblem(alert),
          // The failed change has told people about the cause.
          isUntold: followsFailure(alert, operations, now) || undefined,
        })),
    ];
    return new Map(problems.map((problem) => [problem.key, problem]));
  }

  /** A driver that tries again says "connecting", which doesn't end an outage and doesn't start one. */
  private connectionProblem(
    connection: Connection,
    machines: Machine[],
  ): Problem[] {
    const { id, state } = connection;
    const key = connectionKey(id);
    if (state !== "failed" && !this.since.has(key)) return [];
    return [
      {
        key,
        source: "machines",
        level: "warning",
        title: lostTitle(connection),
        machineId: machineOf(id, machines),
        holdMs: outageMs,
      },
    ];
  }

  /** Whether a problem has come and gone for a while. Call it at every look that sees the problem. */
  private isUnsteady(key: string, now: number): boolean {
    const from = this.unsteady.get(key)?.from ?? now;
    this.unsteady.set(key, { from, last: now });
    return now - from >= unsteadyMs;
  }

  /** Whether a problem came back soon after people heard that it was over. */
  private hasReturned({ key, at }: Entry): boolean {
    const end = this.inbox.lastEnd(key);
    return end !== undefined && Date.parse(at) - end < returnMs;
  }

  /** Whether a problem that the state no longer has is really over, and not just out of sight. */
  private canTell(
    { key, machineId, appId }: Entry,
    state: Readonly<DenState>,
    now: number,
  ): boolean {
    const { machines, connections } = state;
    const [kind] = key.split(":", 1);
    const rest = key.slice(kind!.length + 1);
    if (key === homeKey) {
      const home = homeOf(state);
      // After a restart of the den, nobody knows yet whether the machines answer.
      return (
        !home ||
        home.connected ||
        machines.some(({ id, online }) => online && home.machines.includes(id))
      );
    }
    if (kind === "machine") {
      // "Home is offline" can take the place of a machine that is still off.
      const machine = machines.find(({ id }) => id === rest);
      return !machine || machine.online === true;
    }
    if (this.isSettling(machineId, now) || this.isSettling(appId, now)) {
      return false;
    }
    if (kind === "connection") {
      const connection = connections.find(({ id }) => id === rest);
      return !connection || connection.state === "connected";
    }
    const source = connections.find(({ id }) => rest.startsWith(`${id} `));
    return !source || source.state === "connected";
  }

  private resolve(
    { key, at, isUntold, machineId }: Entry,
    state: Readonly<DenState>,
    now: number,
  ): void {
    const { machines, connections } = state;
    if (key.startsWith("alert:")) {
      const { ups } = machines.find(({ id }) => id === machineId) ?? {};
      // A UPS that falls silent takes the alert along, and says nothing about the power.
      const isUnsure = key.endsWith("/ups/power") && ups?.power !== "outlet";
      this.inbox.resolve(
        ...([key, now, isUntold ? "none" : "quiet"] as const),
        isUnsure ? { endTitle: "" } : undefined,
      );
      return;
    }
    const length = duration(this.since.get(key)! - Date.parse(at));
    const machine = machines.find(({ id }) => machineKey(id) === key);
    const connection = connections.find(({ id }) => connectionKey(id) === key);
    if (key === homeKey && homeOf(state)) {
      this.inbox.resolve(key, now, "loud", {
        title: `Home is back online after ${length}`,
      });
    } else if (machine) {
      this.inbox.resolve(key, now, "loud", {
        title: `${machine.name} is back online after ${length}`,
      });
    } else if (connection) {
      this.inbox.resolve(key, now, "quiet", {
        title:
          connection.purpose === undefined
            ? `Loading ${lowerFirst(connection.name)} works again after ${length}`
            : `${connection.name} works again after ${length}`,
      });
    } else {
      // Someone removed it, which is no news to them.
      this.inbox.resolve(key, now, "none");
    }
  }

  private isSettling(id: string | undefined, now: number): boolean {
    return (this.settling.get(id ?? "") ?? 0) > now;
  }

  private report(operation: Operation, now: number): void {
    const { id, status, startedAt, finishedAt, problem, automatic } = operation;
    if (status === "running") {
      if (problem) this.reportStuck(operation, now);
      return;
    }
    const started = Date.parse(startedAt);
    const ended = finishedAt ? Date.parse(finishedAt) : now;
    // An interrupted change has no end, so only its start tells how old it is.
    const age = now - (finishedAt ? ended : started);
    const tookMs = ended - started;
    if (status === "succeeded" && tookMs < longOperationMs) return;
    // Whoever has stopped it knows.
    if (status === "stopped" && !this.inbox.find(operationKey(id))) return;
    const key = operationKey(id);
    const told = this.inbox.find(key);
    // Whoever heard that it is stuck also hears how it ended, however old it is.
    if (told ? !told.isOngoing : age > newsMs) return;

    const entry = { key, source: "operations", at: ended };
    if (status === "succeeded" || status === "stopped") {
      this.inbox.save(
        {
          ...entry,
          level: "info",
          title: describeChange(operation),
          text: `Took ${duration(tookMs)}`,
        },
        "loud",
      );
    } else {
      this.inbox.save(
        {
          ...entry,
          level: "warning",
          title: describeChange(operation),
          text: problem,
        },
        // Nobody was there to see a change fail that nobody has started.
        status === "failed" && tookMs < noticedMs && !automatic
          ? "none"
          : "loud",
      );
    }
  }

  /** A running change has a problem from the moment when it takes too long. */
  private reportStuck(operation: Operation, now: number): void {
    const { id, target } = operation;
    const key = operationKey(id);
    if (this.inbox.find(key)) return;
    this.inbox.save(
      {
        key,
        source: "operations",
        level: "warning",
        title: `${describeChange(operation)} is taking longer than usual`,
        appId: target.kind === "app" ? target.id : undefined,
        isOngoing: true,
        at: now,
      },
      "loud",
    );
  }

  /** Tells about a failed run that nobody started here, once per failure. */
  private reportRun(
    { id, name, running, lastRun }: Automation,
    now: number,
  ): void {
    if (running) {
      this.ran.add(id);
      return;
    }
    const hasJustEnded = this.ran.delete(id);
    if (!lastRun || lastRun.succeeded || lastRun.stopped) return;
    const at = Date.parse(lastRun.at);
    // The time can be when the run started, so one that took days is still news when it ends.
    if (now - at > newsMs && !hasJustEnded) return;
    const key = `automation:${id}`;
    const told = this.inbox.find(key);
    if (told && Date.parse(told.at) === at) return;
    if (this.runsHere(id).some((run) => isRun(run, at, now))) return;
    this.inbox.save(
      {
        key,
        source: "automations",
        level: "warning",
        title: `Automation "${name}" failed`,
        text: lastRun.problem,
        at,
      },
      "loud",
    );
  }
}

/**
 * Whether a run that was started here is the one that another system dates to `at`, and has told how it
 * ended. After a restart of the den in the middle, only the other system can tell that.
 */
function isRun(
  { status, startedAt, finishedAt = startedAt }: Operation,
  at: number,
  now: number,
): boolean {
  const end = status === "running" ? now : Date.parse(finishedAt);
  return (
    status !== "interrupted" &&
    at >= Date.parse(startedAt) - clocksMs &&
    at <= end + clocksMs
  );
}

/** Whether an app has a problem because the last change to it failed, which is news by itself. */
function followsFailure(
  { appId, since }: Alert,
  operations: Operation[],
  now: number,
): boolean {
  // Newest first, except that one from a clock that was ahead comes before all others.
  const last = operations.find(
    ({ target, startedAt }) =>
      target.kind === "app" &&
      target.id === appId &&
      Date.parse(startedAt) <= now,
  );
  if (last?.status !== "failed" && last?.status !== "interrupted") return false;
  const end = Date.parse(last.finishedAt ?? last.startedAt);
  return Date.parse(since) <= end + settleMs;
}

const operationKey = (id: string) => `operation:${id}`;
const machineKey = (id: string) => `machine:${id}`;
const connectionKey = (id: string) => `connection:${id}`;
/** The connection comes first, because a silent system can't say that its alert is over. */
const alertKey = ({ source, id }: Alert) => `alert:${source} ${id}`;

/** "agent:home-server" is a connection to that machine. */
function machineOf(
  connectionId: string,
  machines: Machine[],
): string | undefined {
  return machines.find(({ id }) => connectionId.endsWith(`:${id}`))?.id;
}

/**
 * One outage of the line at home takes the home den and all machines there away, and is one piece of news.
 * The home den uses the same key when it can't reach this den. When both work and only the line between
 * them is gone, each says something, and a device shows the last one only.
 */
export const homeKey = "dens";

const homeOf = ({ dens }: Readonly<DenState>) =>
  dens.role === "main" ? dens.home : undefined;

function homeIsGone(state: Readonly<DenState>): boolean {
  const home = homeOf(state);
  // A single machine can also have a problem of its own.
  if (!home || home.connected || home.machines.length < 2) return false;
  return home.machines.every(
    (id) => state.machines.find((one) => one.id === id)?.online === false,
  );
}

/** Without this, nobody would notice that the home den is closed until the day when they need it. */
function lostHomeProblem(state: Readonly<DenState>): Problem[] {
  const home = homeOf(state);
  if (home?.addAgain !== "login-changed") return [];
  return [
    {
      key: "home-den",
      source: "machines",
      level: "warning",
      title: lostHome.title,
      machineId: home.machineId,
      holdMs: 0,
    },
  ];
}

const homeProblem = (): Problem => ({
  key: homeKey,
  source: "machines",
  level: "critical",
  title: "Home is offline",
  holdMs: outageMs,
});

function machineProblem({ id, name }: Machine): Problem {
  return {
    key: machineKey(id),
    source: "machines",
    level: "critical",
    title: `${name} is offline`,
    machineId: id,
    holdMs: outageMs,
  };
}

/** Its page has the text, and a notification says enough without it. */
function alertProblem(alert: Alert): Problem {
  const { id, level, title, endTitle, machineId, appId } = alert;
  return {
    key: alertKey(alert),
    source: level === "critical" ? "critical" : "alerts",
    level,
    title,
    ...(endTitle && { endTitle }),
    alertId: id,
    machineId,
    appId,
    holdMs: alertMs,
  };
}

function duration(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / minute));
  const count = (value: number, unit: string) =>
    `${value} ${unit}${value === 1 ? "" : "s"}`;
  if (minutes < 60) return count(minutes, "minute");
  const hours = Math.floor(minutes / 60);
  if (hours >= 24) return count(Math.round(hours / 24), "day");
  const rest = minutes % 60;
  return rest === 0
    ? count(hours, "hour")
    : `${count(hours, "hour")} ${count(rest, "minute")}`;
}
