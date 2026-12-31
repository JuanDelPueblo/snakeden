import type { Database } from "bun:sqlite";
import { asker } from "./asker.ts";
import { databaseProblem } from "./database.ts";
import {
  NeedsAgreement,
  PartlyDone,
  Problem,
  type Progress,
} from "./drivers.ts";
import { logError } from "./log.ts";
import type { LiveState } from "./state.ts";
import type { Operation, OperationStep, TargetKind } from "./types.ts";

export type NewOperation = Pick<
  Operation,
  "title" | "action" | "target" | "automatic" | "firstStep" | "installsUpdate"
> & {
  /** After this long, the operation tells people that something may be wrong. It still goes on. */
  timeoutMs: number;
  /** Set for one that another den has begun on a machine, which tells about it again after a restart. */
  elsewhere?: Pick<Operation, "id" | "startedAt">;
  /** Who has asked for it, when that isn't known from the request. */
  from?: string;
  /** What another den has to know to go on with it, besides what the driver tells it. */
  context?: Record<string, string>;
  vmCopyAt?: string;
  restores?: Operation["restores"];
};

/** An operation of an earlier den that may still go on. */
export type Unfinished = Pick<Operation, "id" | "action" | "target"> & {
  /** As the driver gave it to `Progress.continues`. */
  job: string;
  /** Whether more would have followed after it. */
  isPart?: boolean;
  context: Record<string, string>;
};
type Kept = Operation & {
  /** Neither its end nor its interruption is up to this den. */
  isElsewhere?: true;
  continuation?: Pick<Unfinished, "job" | "isPart" | "context">;
};

type Row = { operation: string };

const recentCount = 20;
const pageSize = 50;
/** The clocks of the den and of a machine are never quite the same. */
const clockSlackMs = 5_000;
/** An installation of packages that takes longer than this has got stuck. */
const longestMs = 2 * 60 * 60_000;
/** A machine names its own steps, so it could go on forever. */
const mostSteps = 50;

/** Runs every change that SnakeDen makes, one at a time per target, and remembers them. */
export class Operations {
  private readonly running = new Map<string, Kept>();
  /** Those of the den before this one, until somebody goes on with them. */
  private unfinished: Kept[] = [];
  /** Finished ones, newest first. */
  private recent: Operation[];
  /** Those that somebody is stopping. */
  private readonly stopping = new WeakSet<Kept>();
  /** Those whose newest state isn't in the database yet. */
  private readonly unsaved = new Set<Kept>();
  private saveTimer: Timer | undefined;

  constructor(
    private readonly database: Database,
    private readonly state: LiveState,
    /** How long to wait before saving again after a failure. Only tests change this. */
    private readonly retryMs = 10_000,
  ) {
    const ended = new Map(this.markInterrupted().map((one) => [one.id, one]));
    const newest = this.page({})
      .operations.filter(({ status }) => status !== "running")
      .slice(0, recentCount)
      .map((one) => ended.get(one.id) ?? one);
    // The end of a change is news, however many newer ones there are.
    this.recent = [...new Set([...newest, ...ended.values()])];
    this.publish();
  }

  /**
   * Somebody is about to stop what runs for this target, if it's one of these actions. When it ends
   * without success now, that is what they wanted. The answer is for when it couldn't be stopped.
   */
  expectStop(
    target: Pick<Operation["target"], "kind" | "id">,
    actions: string[],
  ): () => void {
    const operation = this.running.get(`${target.kind} ${target.id}`);
    if (!operation || !actions.includes(operation.action)) return () => {};
    this.stopping.add(operation);
    return () => this.stopping.delete(operation);
  }

  /** Returns at once. The operation goes on by itself and never rejects. */
  start(
    {
      title,
      action,
      target,
      timeoutMs,
      automatic,
      installsUpdate,
      firstStep,
      vmCopyAt,
      restores,
      context = {},
      elsewhere,
      from = automatic ? undefined : asker.getStore(),
    }: NewOperation,
    run: (progress: Progress) => Promise<void>,
  ): Operation {
    const lock = lockOf({ target, action });
    const other = this.running.get(lock);
    if (other) {
      throw new Problem(
        `"${other.title}" is still running. Try again when it's done.`,
        409,
      );
    }

    const operation: Kept = {
      // These ids sort by time, which is how the history is ordered.
      id: elsewhere?.id ?? Bun.randomUUIDv7(),
      action,
      title,
      target,
      status: "running",
      steps: [],
      startedAt: elsewhere?.startedAt ?? new Date().toISOString(),
      ...(elsewhere && { isElsewhere: true }),
      ...(automatic && { automatic }),
      ...(installsUpdate && { installsUpdate }),
      ...(firstStep && { firstStep }),
      ...(from && { from }),
      ...(vmCopyAt && { vmCopyAt }),
      ...(restores && { restores }),
    };
    this.save(operation);
    this.carryOut(operation, run, timeoutMs, context);
    return withoutNote(structuredClone(operation));
  }

  /** The id of one that has begun elsewhere, by its last part. */
  findId(ending: string): string | undefined {
    return this.database
      .query<{ id: string }, [string]>(
        "SELECT id FROM operations WHERE id LIKE '%' || ?",
      )
      .get(ending)?.id;
  }

  /** Adds one that has ended elsewhere, unless the history knows its end already. */
  record(ended: Omit<Operation, "steps">, steps: OperationStep[] = []): void {
    const { id } = ended;
    if (this.running.values().some((one) => one.id === id)) return;
    const known = this.database
      .query<{ status: string }, [string]>(
        "SELECT status FROM operations WHERE id = ?",
      )
      .get(id);
    if (known && !["running", "interrupted"].includes(known.status)) return;
    const operation: Operation = { ...ended, steps };
    this.save(operation);
    this.recent = [operation, ...this.recent.filter((one) => one.id !== id)]
      .sort((a, b) => (a.id < b.id ? 1 : -1))
      .slice(0, recentCount);
    this.publish();
  }

  /**
   * Adds the packages that an operation has changed at `at`, which the machine tells after its end. Returns
   * "running" when it's too early for that, and "unknown" when there is no such operation.
   */
  addPackages(
    target: Pick<Operation["target"], "kind" | "id">,
    actions: string[],
    at: string,
    packages: NonNullable<Operation["packages"]>,
  ): "added" | "running" | "unknown" {
    const time = Date.parse(at);
    const found = this.page({
      targetKind: target.kind,
      targetId: target.id,
    }).operations.find(({ action, status, startedAt, finishedAt }) => {
      const started = Date.parse(startedAt);
      // One that was interrupted has no end.
      const ended = finishedAt ? Date.parse(finishedAt) : started + longestMs;
      return (
        actions.includes(action) &&
        started - clockSlackMs <= time &&
        (status === "running" || time <= ended + clockSlackMs)
      );
    });
    if (!found) return "unknown";
    if (found.status === "running") return "running";
    if (found.packages) return "added";
    const changed = { ...found, packages };
    this.save(changed);
    this.recent = this.recent.map((one) =>
      one.id === found.id ? changed : one,
    );
    this.publish();
    return "added";
  }

  /** What the den before this one couldn't see the end of. */
  listUnfinished(): Unfinished[] {
    return this.unfinished.map(({ id, action, target, continuation }) => ({
      ...{ id, action, target },
      ...continuation!,
    }));
  }

  /** Goes on with one of them, as if this den had started it. */
  resume(
    id: string,
    run: (progress: Progress) => Promise<void>,
    timeoutMs: number,
  ): void {
    const operation = this.unfinished.find((one) => one.id === id);
    if (!operation) return;
    this.unfinished = this.unfinished.filter((one) => one !== operation);
    const context = operation.continuation!.context;
    this.carryOut(operation, run, timeoutMs, context);
  }

  /** Ends those that nobody could go on with. */
  interruptRest(): void {
    for (const operation of this.unfinished) {
      this.running.delete(lockOf(operation));
      this.interrupt(operation);
      this.recent = [operation, ...this.recent].slice(0, recentCount);
    }
    this.unfinished = [];
    this.publish();
  }

  private carryOut(
    operation: Kept,
    run: (progress: Progress) => Promise<void>,
    timeoutMs: number,
    context: Record<string, string>,
  ): void {
    const lock = lockOf(operation);
    this.running.set(lock, operation);
    this.publish();
    const append = (step: OperationStep) => {
      if (operation.steps.length === mostSteps) operation.steps.pop();
      operation.steps.push(step);
    };
    const progress: Progress = {
      fail: () => {
        finishStep(operation, "failed");
        this.save(operation);
        this.publish();
      },
      continues: (job, isPart) => {
        if (operation.status !== "running") return;
        operation.continuation = { job, context, ...(isPart && { isPart }) };
        this.save(operation);
      },
      step: (stepTitle, { restartsDen, recovery } = {}) => {
        if (operation.status !== "running") return;
        const last = operation.steps.at(-1);
        if (
          last?.title === stepTitle &&
          (last.status === "running" || recovery)
        ) {
          // Repeated reports can confirm recovery, but can't undo that confirmation.
          if (last.status !== "running" || recovery?.status !== "succeeded")
            return;
          last.status = "succeeded";
        } else {
          const failed = recovery?.failedAt;
          finishStep(
            operation,
            recovery && (!failed || failed === last?.title)
              ? "failed"
              : "succeeded",
          );
          // A fast failure can happen between two reports from the machine.
          if (failed && failed !== last?.title)
            append({ title: failed, status: "failed" });
          append({
            title: stepTitle,
            status: recovery?.status ?? "running",
            ...(!recovery && restartsDen && { restartsDen }),
          });
        }
        if (recovery?.status === "succeeded") operation.appRecovered = true;
        this.save(operation);
        this.publish();
      },
    };
    void this.follow(operation, () => run(progress), timeoutMs).then(() => {
      this.running.delete(lock);
      this.recent = [operation, ...this.recent].slice(0, recentCount);
      this.publish();
    });
  }

  /** Newest first. `before` is the id of the last operation that the reader already has. */
  page({
    before,
    targetId,
    targetKind,
    failed = false,
  }: {
    before?: string;
    targetId?: string;
    targetKind?: TargetKind;
    /** Only those that failed or were interrupted. */
    failed?: boolean;
  }): { operations: Operation[]; more: boolean } {
    const rows = this.database
      .query<Row, Record<string, string | number | null>>(
        `SELECT operation FROM operations
        WHERE ($before IS NULL OR id < $before)
          AND ($targetId IS NULL OR target_id = $targetId)
          AND ($targetKind IS NULL OR target_kind = $targetKind)
          AND ($failed = 0 OR status IN ('failed', 'interrupted'))
        ORDER BY id DESC LIMIT $limit`,
      )
      .all({
        before: before ?? null,
        targetId: targetId ?? null,
        targetKind: targetKind ?? null,
        failed: Number(failed),
        limit: pageSize + 1,
      });
    return {
      operations: rows.slice(0, pageSize).map(parse).map(withoutNote),
      more: rows.length > pageSize,
    };
  }

  private async follow(
    operation: Operation,
    run: () => Promise<void>,
    timeoutMs: number,
  ): Promise<void> {
    // Nothing can call a change back once it was sent. So the operation stays open until its driver
    // knows the result, and nobody can start a second change on top of it.
    const timer = setTimeout(() => {
      operation.problem = `Taking longer than usual. Check ${operation.target.name}.`;
      this.save(operation);
      this.publish();
    }, timeoutMs);
    try {
      await run();
      delete operation.problem;
      finishStep(operation, "succeeded");
      operation.status = "succeeded";
    } catch (error) {
      const isStopped = this.stopping.has(operation);
      finishStep(operation, isStopped ? "stopped" : "failed");
      operation.status = isStopped ? "stopped" : "failed";
      if (error instanceof PartlyDone) operation.outcome = error.outcome;
      if (error instanceof NeedsAgreement) operation.asks = error.asks;
      if (isStopped && error instanceof Problem) {
        delete operation.problem;
      } else if (error instanceof Problem || error instanceof PartlyDone) {
        operation.problem = error.message;
      } else {
        operation.problem =
          databaseProblem(error) ??
          "Something unexpected went wrong. The server log has the details.";
        logError(`${operation.title} failed`, error);
      }
    }
    clearTimeout(timer);
    operation.finishedAt = new Date().toISOString();
    delete (operation as Kept).continuation;
    delete (operation as Kept).isElsewhere;
    this.save(operation);
  }

  /** Returns those that the end of the last den has ended. */
  private markInterrupted(): Operation[] {
    const all = this.database
      .query<Row, []>(
        "SELECT operation FROM operations WHERE status = 'running'",
      )
      .all()
      .map(parse);
    // These go on without this den, and the machine tells about them again.
    for (const { id } of all.filter(({ isElsewhere }) => isElsewhere)) {
      this.database.query("DELETE FROM operations WHERE id = ?").run(id);
    }
    const rows = all.filter(({ isElsewhere }) => !isElsewhere);
    this.unfinished = rows.filter(({ continuation }) => continuation);
    for (const operation of this.unfinished) {
      // Nobody else may change the same thing until it's known how this ended.
      this.running.set(lockOf(operation), operation);
    }
    const ended = rows.filter(({ continuation }) => !continuation);
    for (const operation of ended) this.interrupt(operation);
    return ended;
  }

  private interrupt(operation: Kept): void {
    delete operation.continuation;
    if (operation.steps.at(-1)?.restartsDen) {
      // It may say that it takes too long.
      delete operation.problem;
      finishStep(operation, "succeeded");
      operation.status = "succeeded";
      operation.finishedAt = new Date().toISOString();
      this.save(operation);
      return;
    }
    finishStep(operation, "failed");
    operation.status = "interrupted";
    operation.problem = `SnakeDen restarted before this was done. Check ${operation.target.name} before you try again.`;
    this.save(operation);
  }

  /**
   * A full disk must not keep anyone from restarting an app, so this only logs a failure and tries
   * again later. Otherwise the next den would take a change that has ended for an interrupted one.
   */
  private save(operation: Operation): void {
    try {
      this.database
        .query(
          `INSERT OR REPLACE INTO operations (id, target_kind, target_id, status, operation)
          VALUES ($id, $kind, $targetId, $status, $operation)`,
        )
        .run({
          id: operation.id,
          kind: operation.target.kind,
          targetId: operation.target.id,
          status: operation.status,
          operation: JSON.stringify(operation),
        });
      this.unsaved.delete(operation);
    } catch (error) {
      if (!this.unsaved.has(operation)) {
        logError(`Couldn't save the operation "${operation.title}"`, error);
      }
      this.unsaved.add(operation);
      this.saveTimer ??= setTimeout(() => {
        this.saveTimer = undefined;
        for (const one of this.unsaved) this.save(one);
      }, this.retryMs).unref();
    }
  }

  private publish(): void {
    this.state.setOperations(
      [...this.running.values(), ...this.recent]
        .sort((a, b) => (a.id < b.id ? 1 : -1))
        .map(withoutNote),
    );
  }
}

function parse(row: Row): Kept {
  return JSON.parse(row.operation) as Kept;
}

// After a restart, the den waits for the apps to report again. That check must never block a rollback.
const lockOf = ({ target, action }: Pick<Operation, "target" | "action">) =>
  target.kind === "machine" && action === "check"
    ? `machine-check ${target.id}`
    : `${target.kind} ${target.id}`;

/** What is only for the next den isn't for browsers. */
function withoutNote({
  continuation: _,
  isElsewhere: __,
  ...operation
}: Kept): Operation {
  return operation;
}

function finishStep(
  operation: Operation,
  status: "succeeded" | "failed" | "stopped",
): void {
  const step = operation.steps.at(-1);
  if (step?.status === "running") step.status = status;
}
