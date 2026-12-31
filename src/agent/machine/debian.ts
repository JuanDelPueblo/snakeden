import type { Machine } from "../../config/machine.ts";
import type { Run } from "../run.ts";
import { lookAtSystems } from "./debian-keeper.ts";
import {
  lookAtFirewall,
  lookAtPackages,
  lookAtUpdates,
} from "./debian-look.ts";
import { lookAtSsh } from "./debian-look-ssh.ts";
import type { DebianChanger } from "./debian-types.ts";
import type { Paths } from "./files.ts";
import type { Found } from "./plan.ts";
import type { debianTopics, Findings } from "./types.ts";

type Topic = (typeof debianTopics)[number];

/** The looks at what only a machine with its own Debian has, with how to change it. */
export function debianLooks(
  want: Machine,
  {
    run,
    paths,
    root,
    changer,
  }: { run: Run; paths: Paths; root: string; changer?: DebianChanger },
): Record<Topic, () => Promise<Findings>> {
  const canChange = changer !== undefined;
  const places = { etc: paths.etc, root };
  const looks: Record<Topic, () => Promise<Found>> = {
    packages: () => lookAtPackages(want, run),
    updates: async () => {
      const [updates, systems] = await Promise.all([
        lookAtUpdates(want, run, places, canChange),
        lookAtSystems(want, run, paths),
      ]);
      return {
        changes: [...updates.changes, ...systems.changes],
        problems: [...updates.problems, ...systems.problems],
      };
    },
    ssh: () => lookAtSsh(want, run, places, canChange),
    firewall: () => lookAtFirewall(want, run, places, changer),
  };
  const withMake = (topic: Topic) => async (): Promise<Findings> => {
    const { changes, problems } = await looks[topic]();
    const titles = changes.map(({ title }) => title);
    // All of a topic changes together.
    let work: Promise<void> | undefined;
    return {
      changes: changes.map((shown) => ({
        ...shown,
        needsPerson: true,
        make: (step) => (work ??= changer!.change(topic, want, titles, step)),
      })),
      problems,
    };
  };
  return {
    packages: withMake("packages"),
    updates: withMake("updates"),
    ssh: withMake("ssh"),
    firewall: withMake("firewall"),
  };
}
