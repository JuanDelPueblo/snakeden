import { describeVersion } from "../../core/system-version.ts";
import type { Report } from "../../agent/protocol.ts";
import type { Found } from "./own-alerts.ts";

const hour = 60 * 60 * 1000;
const day = 24 * hour;
/** An update is found at night. Nobody has to hear of it before they get up. */
const urgentMs = 12 * hour;
const waitsMs = 7 * day;
/** The system is built anew each night, so by then something is wrong. */
const oldMs = 14 * day;

/** What is wrong with the updates of the system of a machine. One cause is one alert. */
export function aboutUpdates(
  name: string,
  { updates, restartNeededSince }: Report,
  now: Date,
): Found[] {
  if (!updates) return [];
  const { available, isRefused, pausedAt, runs, problem } = updates;
  const { checkedAt, wentBackFrom } = updates;
  const shared = { level: "warning" as const, part: "updates" as const };
  const ageOf = (date: string | undefined) =>
    date ? now.getTime() - Date.parse(date) : 0;

  if (isRefused) {
    return [
      {
        ...{ key: "updates/refused", ...shared },
        title: `${name} refused an update that SnakeDen hasn't signed`,
      },
    ];
  }
  if (available?.failedBefore) {
    return [
      {
        ...{ key: "updates/failed", ...shared, since: available.since },
        title: `An update of ${name} failed and was undone`,
      },
    ];
  }
  if (wentBackFrom) {
    return [
      {
        ...{ key: "updates/failed", ...shared },
        title: `The version of ${describeVersion(wentBackFrom)} failed on ${name} and was undone`,
      },
    ];
  }
  if (available) {
    const { since, isUrgent } = available;
    const { urgentSince = since } = available;
    const age = ageOf(since);
    if (isUrgent && ageOf(urgentSince) >= urgentMs) {
      return [
        {
          ...{ key: "updates/urgent", ...shared, since: urgentSince },
          title: `An update for ${name} closes a serious security hole`,
        },
      ];
    }
    if (!pausedAt && age >= waitsMs) {
      return [
        {
          ...{ key: "updates/waits", ...shared, since },
          title: `An update for ${name} has waited for a week`,
        },
      ];
    }
    return [];
  }
  // The system of a new machine can be old, until it has looked for the first time.
  if (!checkedAt && !problem) return [];
  // A restart into a newer one is all that is missing.
  if (pausedAt || restartNeededSince || ageOf(runs?.builtAt) < oldMs) return [];
  return [
    {
      ...{ key: "updates/none", ...shared },
      title: `${name} got no updates for two weeks`,
    },
  ];
}
