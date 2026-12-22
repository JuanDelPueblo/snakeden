import type { AppsHost } from "../../core/apps-host.ts";
import type { Den } from "../../core/den.ts";
import { logError } from "../../core/log.ts";
import { isOlder, plainVersion } from "../../helper/versions.ts";
import type { Link } from "./link.ts";
import type { Pace } from "./pace.ts";

/** What a change touches that needs Komodo's program on a machine, or that can. */
const usesKomodo = ["app", "automation", "config"];

/**
 * After an update of Komodo, brings its program on each machine that joined to the same version. It takes
 * one machine after the other, so that a version that doesn't work stops at the first.
 */
export async function keepKomodoEqual(
  options: {
    den: Den;
    appsHost: AppsHost;
    links: () => Link[];
    /** Whether nothing else happens to this machine, such as its removal. */
    isFree: (link: Link) => boolean;
    /** Ends when it's done or has failed. False when it couldn't begin now. */
    update: (link: Link) => Promise<"updated" | "failed" | "busy">;
    pace: Pace;
  },
  signal: AbortSignal,
): Promise<void> {
  const { den, appsHost, links, isFree, update, pace } = options;
  /** When to try a machine again, and how often it has failed. */
  const failures = new Map<string, { count: number; until: number }>();

  function isReady(link: Link, version: string): boolean {
    const { report, id } = link;
    const { until = 0 } = failures.get(id) ?? {};
    return (
      link.isReady &&
      !link.isCopied &&
      isFree(link) &&
      performance.now() >= until &&
      report?.periphery !== undefined &&
      isOlder(report.periphery, version) &&
      !report.jobs.some(({ status }) => status === "running") &&
      !den.state
        .read()
        .operations.some(
          ({ status, target }) =>
            status === "running" &&
            (usesKomodo.includes(target.kind) || target.id === id),
        )
    );
  }

  async function look(): Promise<void> {
    // Without a machine that could need it, nothing is asked.
    if (!links().some(({ report }) => report?.periphery)) return;
    const version = await appsHost.version();
    // One that is still being made has another kind of number, and may not have a program yet.
    if (!plainVersion.test(version)) return;
    for (const link of links()) {
      const own = link.report?.periphery;
      // Komodo itself may have gone back.
      if (own && !isOlder(own, version)) link.setStuck(undefined);
      if (signal.aborted || !isReady(link, version)) continue;
      const result = await update(link);
      if (result === "updated") failures.delete(link.id);
      if (result !== "failed") continue;
      const count = (failures.get(link.id)?.count ?? 0) + 1;
      const wait = Math.min(pace.retryMs * 2 ** (count - 1), pace.longestMs);
      failures.set(link.id, { count, until: performance.now() + wait });
      // The next machine would likely have the same trouble, so it waits for the next look.
      return;
    }
  }

  while (!signal.aborted) {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(done, pace.versionsMs);
      signal.addEventListener("abort", done, { once: true });
      function done() {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      }
    });
    if (signal.aborted) return;
    try {
      await look();
    } catch (error) {
      // Komodo is away while it's being updated itself. Its driver tells people about that.
      if (!(error instanceof Error && error.name === "Problem")) {
        logError("Couldn't compare the versions of Komodo", error);
      }
    }
  }
}
