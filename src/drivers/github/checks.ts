import type { Client, PullDetails } from "./api.ts";

export type Objection = {
  problem: string;
  /** Set when time alone may solve it. */
  waiting?: true;
};

type Run = {
  workflow_id: number;
  event: string;
  run_number: number;
  status: string;
  conclusion: string | null;
};

/** GitHub calls a new commit clean until its first check is there. */
const timeToBegin = 2 * 60_000;

/** What speaks against merging a pull request now, apart from what it changes. */
export async function findObjection(
  client: Client,
  pull: PullDetails,
  /** What people call the bot. */
  botName: string,
  /** When its newest commit was made, as far as that is known. */
  committedAt: string | undefined,
): Promise<Objection | undefined> {
  if (pull.draft) return { problem: "It's still a draft." };
  if (pull.mergeable === false || pull.mergeable_state === "dirty") {
    return {
      problem: `It conflicts with a newer change in Git. Wait until ${botName} has renewed it.`,
    };
  }
  const age = committedAt ? Date.now() - Date.parse(committedAt) : Infinity;
  const checks = await readChecks(
    client,
    pull.head.sha,
    // The clock of whoever made the commit can be wrong in both directions.
    Math.abs(age) < timeToBegin,
  );
  if (checks === "failed") {
    return {
      problem: "One of its checks failed. Look at it before you go on.",
    };
  }
  if (checks === "running") {
    return { problem: "Its checks are still running.", waiting: true };
  }
  switch (pull.mergeable_state) {
    case "clean":
    case "has_hooks":
      return undefined;
    case "behind":
      return {
        problem: `It's older than the newest change in Git. Wait until ${botName} has renewed it.`,
      };
    case "unknown":
      return {
        problem: "GitHub is still working out whether it can be accepted.",
        waiting: true,
      };
    // "unstable" also covers the checks of apps, which a personal token can't read one by one.
    case "unstable":
      return { problem: "One of its checks hasn't passed." };
    default:
      return { problem: "The rules of the repository don't allow it yet." };
  }
}

async function readChecks(
  client: Client,
  commit: string,
  isNew: boolean,
): Promise<"passed" | "running" | "failed"> {
  const [{ statuses }, { workflow_runs }] = await Promise.all([
    client.get<{ statuses: { state: string }[] }>(
      `/commits/${commit}/status?per_page=100`,
    ),
    client.get<{ workflow_runs: Run[] }>(
      `/actions/runs?head_sha=${commit}&per_page=100`,
    ),
  ]);
  const states = statuses.map(({ state }) =>
    state === "success" ? "passed" : state === "pending" ? "running" : "failed",
  );
  // A workflow that ran again for the same commit counts with its last result.
  const runs = Map.groupBy(
    workflow_runs,
    ({ workflow_id, event }) => `${workflow_id} ${event}`,
  );
  for (const same of runs.values()) {
    const { status, conclusion } = same.reduce((a, b) =>
      b.run_number > a.run_number ? b : a,
    );
    states.push(
      status !== "completed"
        ? "running"
        : ["success", "neutral", "skipped"].includes(conclusion ?? "")
          ? "passed"
          : "failed",
    );
  }
  if (states.length === 0 && isNew) return "running";
  return (
    (["failed", "running"] as const).find((state) => states.includes(state)) ??
    "passed"
  );
}
