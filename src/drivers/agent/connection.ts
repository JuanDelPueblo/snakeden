import type { ConnectionDetails, ConnectionFact } from "../../core/drivers.ts";
import type { Link } from "./link.ts";
import type { Pace } from "./pace.ts";
import type { FindRelease } from "./releases.ts";

/** The page of the connection to a machine. What is on the machine has a page of its own. */
export const agentDetails = (
  link: Link,
  findRelease: FindRelease,
  pace: Pace,
): ConnectionDetails => ({
  without: "Only the last known state, and no changes from here.",

  async read() {
    const { report, apps } = link;
    const facts: ConnectionFact[] = [
      ...(report
        ? [
            {
              name: "SnakeDen's program",
              value: `Version ${report.agentVersion}${findRelease(report) ? ", a newer one is ready" : ""}`,
            },
          ]
        : []),
      ...(apps?.checkedAt
        ? [
            {
              ...{ name: "Read the repository", value: apps.checkedAt },
              isDate: true as const,
            },
          ]
        : []),
    ];
    return { facts, tokens: [] };
  },

  async test() {
    await link.request(
      { kind: "report", findUpdates: false },
      {
        ...{ limitMs: pace.quickMs, awayMs: pace.graceMs },
        late: `${link.name} takes too long to answer. Try again.`,
      },
    ).done;
  },
});
