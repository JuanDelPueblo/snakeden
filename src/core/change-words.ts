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

/** What a running change does, for example "Restarting". */
export const doing = ({ action }: Pick<Operation, "action">) =>
  (words[action] ?? other).doing;

/**
 * One line on a change, for example "Restarting Jellyfin" or "Jellyfin restarted". It says the same in
 * the history, in toasts and in notifications.
 */
export function describeChange(operation: Operation): string {
  const { action, status, target, title } = operation;
  const isRun = action === "run";
  if (action === "settings") {
    return ofSettings(status, `the settings of ${target.name}`);
  }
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
  if (operation.action === "settings") {
    return ofSettings(operation.status, "the settings");
  }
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

const ofSettings = (status: Operation["status"], what: string) =>
  ({
    running: `Changing ${what}`,
    succeeded: `Changed ${what}`,
    failed: `Couldn't change ${what}`,
    interrupted: `Changing ${what} didn't finish`,
  })[status];

const doneWord = ({ action }: Operation) => (words[action] ?? other).done;

/** A name keeps its spelling, so this is only for sentences that start with a plain word. */
export const lowerFirst = (text: string) =>
  text.charAt(0).toLowerCase() + text.slice(1);
export const upperFirst = (text: string) =>
  text.charAt(0).toUpperCase() + text.slice(1);
