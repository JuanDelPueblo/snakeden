import {
  Problem,
  type Report,
  type UpdatesDriver,
} from "../../core/drivers.ts";
import type { Homelab } from "./homelab.ts";
import type { Wait } from "./index.ts";

/** The proposals of the pretend homelab. Accepting one takes a moment and always works. */
export function updatesDriver(homelab: Homelab, wait: Wait): UpdatesDriver {
  let report: Report = () => {};
  const reportUpdates = () =>
    report({ updates: homelab.proposals.map(({ update }) => update) });
  const find = (id: string) =>
    homelab.proposals.find(({ update }) => update.id === id);

  return {
    id: "sample-updates",
    name: "Updates",

    async run(send, signal) {
      report = send;
      await wait(700);
      report({ connection: { state: "connected" } });
      reportUpdates();
      await new Promise((resolve) =>
        signal.addEventListener("abort", resolve, { once: true }),
      );
    },

    async acceptUpdate({ id, commit }, progress) {
      const proposal = find(id);
      if (proposal?.update.commit !== commit) {
        throw new Problem("This version isn't proposed anymore.", 409);
      }
      if (proposal.update.accepted) return;
      progress.step("Checking the new version");
      await wait(800);
      progress.step("Accepting the new version");
      await wait(800);
      proposal.update = { ...proposal.update, accepted: true };
      reportUpdates();
    },

    updateArrived(id) {
      homelab.proposals = homelab.proposals.filter(
        ({ update }) => update.id !== id,
      );
      reportUpdates();
    },

    updateNotes: (id) => find(id)?.notes,
  };
}
