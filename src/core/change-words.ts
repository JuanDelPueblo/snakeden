import type { Operation } from "./types.ts";

const words: Record<string, { doing: string; done: string }> = {
  install: { doing: "Installing", done: "installed" },
  start: { doing: "Starting", done: "started" },
  stop: { doing: "Stopping", done: "stopped" },
  restart: { doing: "Restarting", done: "restarted" },
  update: { doing: "Updating", done: "updated" },
  run: { doing: "Running", done: "finished" },
  apply: { doing: "Applying", done: "applied" },
  remove: { doing: "Removing", done: "removed" },
  restore: { doing: "Restoring", done: "restored" },
  add: { doing: "Adding", done: "added" },
};
const other = { doing: "Changing", done: "changed" };

/** Changes of something that belongs to the target, for example its settings. */
const parts: Record<
  string,
  { plain: string; doing: string; done: string; what: string; at: string }
> = {
  settings: {
    plain: "change",
    doing: "Changing",
    done: "Changed",
    what: "the settings",
    at: "of",
  },
  "install-update": {
    plain: "install",
    doing: "Installing",
    done: "Installed",
    what: "the update",
    at: "on",
  },
  "install-updates": {
    plain: "install",
    doing: "Installing",
    done: "Installed",
    what: "updates",
    at: "on",
  },
  "download-update": {
    plain: "download",
    doing: "Downloading",
    done: "Downloaded",
    what: "the update",
    at: "for",
  },
  "make-space": {
    plain: "make",
    doing: "Making",
    done: "Made",
    what: "space",
    at: "on",
  },
  "resume-updates": {
    plain: "resume",
    doing: "Resuming",
    done: "Resumed",
    what: "updates",
    at: "of",
  },
  "go-back": {
    plain: "go back",
    doing: "Going back",
    done: "Went back",
    what: "to an older system",
    at: "on",
  },
  undo: {
    plain: "go back",
    doing: "Going back",
    done: "Went back",
    what: "to an earlier state",
    at: "of",
  },
  "save-state": {
    plain: "take",
    doing: "Taking",
    done: "Took",
    what: "a snapshot",
    at: "of",
  },
  "undo-state": {
    plain: "go back",
    doing: "Going back",
    done: "Went back",
    what: "to a snapshot",
    at: "of",
  },
  "delete-state": {
    plain: "delete",
    doing: "Deleting",
    done: "Deleted",
    what: "a snapshot",
    at: "of",
  },
  "add-share": {
    plain: "add",
    doing: "Adding",
    done: "Added",
    what: "a share",
    at: "on",
  },
  "change-share": {
    plain: "change",
    doing: "Changing",
    done: "Changed",
    what: "a share",
    at: "on",
  },
  "remove-share": {
    plain: "remove",
    doing: "Removing",
    done: "Removed",
    what: "a share",
    at: "on",
  },
  "add-automation": {
    plain: "add",
    doing: "Adding",
    done: "Added",
    what: "an automation",
    at: "to",
  },
  "change-automation": {
    plain: "change",
    doing: "Changing",
    done: "Changed",
    what: "an automation",
    at: "of",
  },
  "turn-on-automation": {
    plain: "turn on",
    doing: "Turning on",
    done: "Turned on",
    what: "an automation",
    at: "of",
  },
  "turn-off-automation": {
    plain: "turn off",
    doing: "Turning off",
    done: "Turned off",
    what: "an automation",
    at: "of",
  },
  "remove-automation": {
    plain: "remove",
    doing: "Removing",
    done: "Removed",
    what: "an automation",
    at: "from",
  },
  /** After a restart that also ended the den. */
  check: {
    plain: "check",
    doing: "Checking",
    done: "Checked",
    what: "the apps",
    at: "on",
  },
  "back-up": {
    plain: "back up",
    doing: "Backing up",
    done: "Backed up",
    what: "selected data",
    at: "to",
  },
  "check-backups": {
    plain: "check",
    doing: "Checking",
    done: "Checked",
    what: "the backups",
    at: "in",
  },
  "repair-backups": {
    plain: "repair",
    doing: "Repairing",
    done: "Repaired",
    what: "the backups",
    at: "in",
  },
  "test-backups": {
    plain: "restore",
    doing: "Restoring",
    done: "Restored",
    what: "a sample",
    at: "from",
  },
  "delete-backups": {
    plain: "delete",
    doing: "Deleting",
    done: "Deleted",
    what: "the backups with a wrong date",
    at: "in",
  },
  "change-backup-selection": {
    plain: "change",
    doing: "Changing",
    done: "Changed",
    what: "the backup selection",
    at: "on",
  },
  "restore-vm": {
    plain: "restore",
    doing: "Restoring",
    done: "Restored",
    what: "the disk",
    at: "for",
  },
  "rollback-vm": {
    plain: "switch back to",
    doing: "Switching back to",
    done: "Switched back to",
    what: "the previous disk",
    at: "for",
  },
  "restore-files": {
    plain: "restore",
    doing: "Restoring",
    done: "Restored",
    what: "files",
    at: "from",
  },
  "restore-machine": {
    plain: "restore",
    doing: "Restoring",
    done: "Restored",
    what: "missing apps",
    at: "from",
  },
  "update-agent": {
    plain: "update",
    doing: "Updating",
    done: "Updated",
    what: "SnakeDen's program",
    at: "on",
  },
};

/** What a running change does, for example "Restarting". */
export const doing = ({
  action,
  installsUpdate,
}: Pick<Operation, "action" | "installsUpdate">) =>
  installsUpdate ? "Updating and restarting" : (words[action] ?? other).doing;

/**
 * One line on a change, for example "Restarting Jellyfin" or "Jellyfin restarted". It says the same in
 * the history, in toasts and in notifications.
 */
export function describeChange(operation: Operation): string {
  const { action, status, target, title, outcome } = operation;
  if (outcome) return outcome;
  const isRun = action === "run";
  const part = parts[action];
  if (part) return ofPart(status, part, ` ${part.at} ${target.name}`);
  const from = action === "apply" ? "changes from " : "";
  switch (status) {
    case "running":
      return `${doing(operation)} ${from}${target.name}`;
    case "succeeded":
      return `${upperFirst(from)}${target.name} ${doneWord(operation)}`;
    case "failed":
      if (isRun) return `${target.name} failed`;
      return `Couldn't ${lowerFirst(title)}${recoveryNote(operation)}`;
    case "stopped":
      return `Stopped ${lowerFirst(doing(operation))} ${from}${target.name}`;
    case "interrupted":
      return isRun
        ? `${target.name} didn't finish`
        : `${doing(operation)} ${from}${target.name} didn't finish`;
  }
}

/** The same where the page already names what was changed, for example "Couldn't restart". */
export function describeChangeHere(operation: Operation): string {
  if (operation.outcome) return operation.outcome;
  const part = parts[operation.action];
  if (part) return ofPart(operation.status, part);
  switch (operation.status) {
    case "running":
      return doing(operation);
    case "succeeded":
      return upperFirst(doneWord(operation));
    case "failed":
      return operation.installsUpdate
        ? "Couldn't update and restart"
        : `Couldn't ${operation.action}${recoveryNote(operation)}`;
    case "stopped":
      return `Stopped ${lowerFirst(doing(operation))}`;
    case "interrupted":
      return `${doing(operation)} didn't finish`;
  }
}

const recoveryNote = ({ appRecovered }: Operation) =>
  appRecovered ? ". Previous app state restored" : "";

function ofPart(
  status: Operation["status"],
  { plain, doing, done, what }: (typeof parts)[string],
  where = "",
): string {
  return {
    running: `${doing} ${what}${where}`,
    succeeded: `${done} ${what}${where}`,
    failed: `Couldn't ${plain} ${what}${where}`,
    stopped: `Stopped ${lowerFirst(doing)} ${what}${where}`,
    interrupted: `${doing} ${what}${where} didn't finish`,
  }[status];
}

const doneWord = ({ action, installsUpdate }: Operation) =>
  installsUpdate ? "updated and restarted" : (words[action] ?? other).done;

/** A name keeps its spelling, so this is only for sentences that start with a plain word. */
export const lowerFirst = (text: string) =>
  text.charAt(0).toLowerCase() + text.slice(1);
/** For example "Home server restarted, but Photos didn't start". */
export function restartedWithout(machine: string, apps: string[]): string {
  const what =
    apps.length > 3
      ? `${apps.length} apps`
      : new Intl.ListFormat("en-GB").format(apps);
  return `${machine} restarted, but ${what} didn't start`;
}

export const upperFirst = (text: string) =>
  text.charAt(0).toUpperCase() + text.slice(1);

/** Why a new version waits for a person. */
export const aboutUnsure = (
  why: string[] = ["SnakeDen can't tell how much this version changes."],
): string => why.join(" ");
