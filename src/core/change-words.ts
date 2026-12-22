import type { Operation } from "./types.ts";

const words: Record<string, { doing: string; done: string }> = {
  start: { doing: "Starting", done: "started" },
  stop: { doing: "Stopping", done: "stopped" },
  restart: { doing: "Restarting", done: "restarted" },
  update: { doing: "Updating", done: "updated" },
  run: { doing: "Running", done: "finished" },
  apply: { doing: "Applying", done: "applied" },
  install: { doing: "Installing", done: "installed" },
  remove: { doing: "Removing", done: "removed" },
  undo: { doing: "Going back", done: "went back" },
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
  "install-updates": {
    plain: "install",
    doing: "Installing",
    done: "Installed",
    what: "updates",
    at: "on",
  },
  "go-back": {
    plain: "go back",
    doing: "Going back",
    done: "Went back",
    what: "to the previous system",
    at: "on",
  },
  /** After a restart that also ended the den. */
  check: {
    plain: "check",
    doing: "Checking",
    done: "Checked",
    what: "the apps",
    at: "on",
  },
  "update-helper": {
    plain: "update",
    doing: "Updating",
    done: "Updated",
    what: "SnakeDen's program",
    at: "on",
  },
};

/** What a running change does, for example "Restarting". */
export const doing = ({ action }: Pick<Operation, "action">) =>
  (words[action] ?? other).doing;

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
  if (action === "stop-undo") {
    return `${describeChangeHere(operation)} for ${target.name}`;
  }
  if (action === "undo" && status !== "failed") {
    // The title is "Take Jellyfin back to 10.11.4".
    if (status === "succeeded") {
      return title.replace(/^Take /, "").replace(/ back to /, " went back to ");
    }
    const running = title.replace(/^Take/, "Taking");
    return status === "running" ? running : `${running} didn't finish`;
  }
  const from = action === "apply" ? "changes from " : "";
  switch (status) {
    case "running":
      return `${doing(operation)} ${from}${target.name}`;
    case "succeeded":
      return `${upperFirst(from)}${target.name} ${doneWord(operation)}`;
    case "failed":
      return isRun ? `${target.name} failed` : `Couldn't ${lowerFirst(title)}`;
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
  if (operation.action === "stop-undo") {
    return {
      running: "Stopping going back",
      succeeded: "Stopped going back",
      failed: "Couldn't stop going back",
      interrupted: "Stopping going back didn't finish",
    }[operation.status];
  }
  switch (operation.status) {
    case "running":
      return doing(operation);
    case "succeeded":
      return upperFirst(doneWord(operation));
    case "failed":
      return operation.action === "undo"
        ? "Couldn't go back"
        : `Couldn't ${operation.action}`;
    case "interrupted":
      return `${doing(operation)} didn't finish`;
  }
}

function ofPart(
  status: Operation["status"],
  { plain, doing, done, what }: (typeof parts)[string],
  where = "",
): string {
  return {
    running: `${doing} ${what}${where}`,
    succeeded: `${done} ${what}${where}`,
    failed: `Couldn't ${plain} ${what}${where}`,
    interrupted: `${doing} ${what}${where} didn't finish`,
  }[status];
}

const doneWord = ({ action }: Operation) => (words[action] ?? other).done;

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
