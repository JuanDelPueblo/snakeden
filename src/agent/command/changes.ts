import type { Options } from "./apps.ts";
import { table } from "./table.ts";

const words = { added: "Added", changed: "Changed", removed: "Removed" };

/** Lists the files of the system that somebody has changed by hand. */
export async function showChanges(options: Options): Promise<number> {
  const { client, terminal, json } = options;
  const files = await client.changes();
  if (json) {
    terminal.out(JSON.stringify(files.map(({ canShow: _, ...one }) => one)));
    return 0;
  }
  if (files.length === 0) {
    terminal.out("Nobody has changed the system of this machine by hand.");
    return 0;
  }
  const rows = files.map(({ path, kind, note = "" }) => [
    ...[words[kind], path, note],
  ]);
  terminal.out(table(rows));
  terminal.out(
    '\nThe system brought its own version of these to /usr/etc. Compare one with "diff /usr/etc/<file> /etc/<file>".',
  );
  return 0;
}
