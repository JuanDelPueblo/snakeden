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
  const level = "warning" as const;
  const ageOf = (date: string | undefined) =>
    date ? now.getTime() - Date.parse(date) : 0;

  if (isRefused) {
    return [
      {
        ...{ key: "updates/refused", level },
        title: `${name} has refused an update that isn't signed by SnakeDen`,
        text: "Nothing has changed on the machine. If it refuses the next one too, somebody may have changed the updates on their way.",
      },
    ];
  }
  if (available?.failedBefore) {
    return [
      {
        ...{ key: "updates/failed", level, since: available.since },
        title: `The new version didn't work on ${name}`,
        text: "The machine went back to the one before by itself. SnakeDen tries again with the next version.",
      },
    ];
  }
  if (wentBackFrom) {
    return [
      {
        ...{ key: "updates/failed", level },
        title: `The version of ${describeVersion(wentBackFrom)} didn't work on ${name}`,
        text: "The machine went back to the one before by itself.",
      },
    ];
  }
  if (available) {
    const { since, isUrgent, isDownloaded, problem: why } = available;
    const { urgentSince = since } = available;
    const age = ageOf(since);
    const next =
      why ??
      (isDownloaded
        ? "Restart it into the new version."
        : "Download the update, and restart it into the new version.");
    if (isUrgent && ageOf(urgentSince) >= urgentMs) {
      return [
        {
          ...{ key: "updates/urgent", level, since: urgentSince },
          title: `An update for ${name} closes a serious security hole`,
          text: pausedAt ? "Its updates are paused. Resume them." : next,
        },
      ];
    }
    if (!pausedAt && age >= waitsMs) {
      return [
        {
          ...{ key: "updates/waits", level, since },
          title: `An update for ${name} has waited for a week`,
          text: next,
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
      ...{ key: "updates/none", level },
      title: `SnakeDen's system on ${name} got no updates for two weeks`,
      text:
        problem ??
        "There is no newer version. Until there is one, security holes stay open.",
    },
  ];
}
