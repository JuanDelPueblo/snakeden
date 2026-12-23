import { Newest } from "./newest.ts";
import type { Report } from "./protocol.ts";

/**
 * Reads the whole machine and sends that. Several can be under way at once, and one that looks for updates
 * can take many minutes, so what it read about the disks is old by then.
 */
export function reportSender({
  read,
  send,
}: {
  read(findUpdates: boolean): Promise<Report>;
  send(report: Report): void;
}): (findUpdates: boolean) => Promise<void> {
  /** How many new looks for updates have ended. */
  let looks = 0;
  const reports = new Newest<Report>();
  return async function sendReport(findUpdates) {
    const before = looks;
    const keep = reports.begin();
    const report = await read(findUpdates);
    const hasOldUpdates = !findUpdates && before !== looks;
    if (findUpdates) looks++;
    // Somebody waits for this one all the same, for example a den that has connected meanwhile. What was
    // found about updates is in the next one too.
    if (hasOldUpdates || !keep(report)) return await sendReport(false);
    send(report);
  };
}
