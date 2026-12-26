import type { BackupTarget } from "./backup.ts";
import { readMachine } from "./machine.ts";
import { hasErrors, type Problem as Mistake, reportTo } from "./problem.ts";

export type NewBackupTarget =
  | {
      kind: "rclone" | "folder";
      name: string;
      path: string;
      schedule: string;
    }
  | { kind: "disk"; name: string; uuid: string; everyDays: number };

/**
 * Adds a place for backups to machine.toml. Everything else in the file stays as it is. The
 * mistake is a sentence for people, for when the machine wouldn't take it.
 */
export function addBackupTarget(
  text: string,
  target: NewBackupTarget,
): { text: string } | { mistake: string } {
  if (mistakesIn(text).length > 0) {
    return { mistake: "machine.toml has a mistake. Correct it in Git first." };
  }
  const { name, kind } = target;
  const values =
    target.kind === "disk"
      ? { name, kind, uuid: target.uuid, every: `${target.everyDays}d` }
      : { name, kind, path: target.path, schedule: target.schedule };
  // A text of JSON is one of TOML too.
  const lines = Object.entries(values).map(
    ([key, value]) => `${key} = ${JSON.stringify(value)}`,
  );
  const start = text.trimEnd();
  // A table at the end of the file can't become a part of another one.
  const next = `${start}${start && "\n\n"}[[backup.target]]\n${lines.join("\n")}\n`;
  const [mistake] = mistakesIn(next);
  if (mistake) return { mistake: mistake.text };
  const targets: BackupTarget[] = readMachine(next, () => {}).backup!.targets;
  if (!targets.some((one) => one.name === name)) {
    return { mistake: "Git can't hold these settings. Choose others." };
  }
  return { text: next };
}

function mistakesIn(text: string): Mistake[] {
  const mistakes: Mistake[] = [];
  readMachine(text, reportTo(mistakes, "machine.toml"));
  return hasErrors(mistakes) ? mistakes : [];
}

/** How rclone calls the service in a config that has only one, such as "drive". */
export function readRemoteName(
  config: string,
): { name: string } | { mistake: string } {
  const names = config
    .split(/\r?\n/)
    .flatMap((line) => /^\s*\[(.+)\]\s*$/.exec(line)?.[1] ?? []);
  const [name, second] = names;
  if (!name) {
    return {
      mistake:
        'Paste the full rclone section for this destination, starting with a name in brackets such as "[drive]".',
    };
  }
  if (second) {
    return {
      mistake:
        "Found more than one service. Paste only the section for this destination.",
    };
  }
  if (!/^[\w.+@-][\w.+@ -]*$/.test(name)) {
    return {
      mistake: "Give the service a simpler name in rclone, such as drive.",
    };
  }
  return { name };
}
