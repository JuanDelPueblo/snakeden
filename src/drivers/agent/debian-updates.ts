import type { Den } from "../../core/den.ts";
import type { Link } from "./link.ts";
import { idOf } from "./other-den.ts";

const day = 24 * 60 * 60_000;
/** More than Debian does. Otherwise a machine in wrong hands could fill the history. */
const mostInADay = 40;

/**
 * Puts each update of a Debian into the history, with the versions of its packages. The machine tells about
 * those from the last weeks, so a den that was away finds out too.
 */
export function adoptUpdates(
  link: Link,
  { operations }: Pick<Den, "operations">,
  now: () => number,
): void {
  /** Those that this den has dealt with since its start. */
  const known = new Set<string>();
  /** When it has dealt with the last ones. */
  let taken: number[] = [];
  link.listen((event) => {
    if (event === "lost") return;
    for (const update of link.report?.updates?.history ?? []) {
      if (known.has(update.id)) continue;
      taken = taken.filter((at) => now() - at < day);
      if (taken.length >= mostInADay) return;
      const target = { kind: "machine" as const, id: link.id, name: link.name };
      const startedAt = link.moveDate(update.startedAt);
      const packages = { changed: update.packages, count: update.count };
      if (update.by === "snakeden") {
        const actions = ["install-updates", "install-update"];
        const answer = operations.addPackages(
          ...([target, actions, startedAt, packages] as const),
        );
        if (answer === "running") continue;
        if (answer === "added") {
          known.add(update.id);
          continue;
        }
      }
      known.add(update.id);
      taken.push(now());
      operations.record({
        id: idOf(`${link.id} ${update.id}`, startedAt, { operations }),
        ...{ title: `Install updates on ${link.name}`, target },
        ...{ action: "install-updates", startedAt, packages },
        finishedAt: link.moveDate(update.endedAt),
        status: update.hasFailed ? "failed" : "succeeded",
        ...(update.by === "debian" && { automatic: true }),
        ...(update.by === "person" && { from: `apt on ${link.name}` }),
        ...(update.hasFailed && {
          problem: `Debian couldn't install everything. Run "sudo apt --fix-broken install" on ${link.name}.`,
        }),
      });
    }
  });
}
