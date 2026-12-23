import { differOnlyInAutomations } from "../../config/only-automations.ts";
import type { App } from "../../core/types.ts";

/**
 * Whether the app goes on while its machine takes over new settings, and stays stopped when it's stopped.
 * Then they only change what it runs now and then, and nothing else comes along with them.
 */
export function keepsRunning(
  app: Pick<App, "automations" | "settingsInGit" | "updates">,
  /** Without files that stay as they are. */
  changed: { path: string; before: string; after: string }[],
  secrets: unknown[],
): boolean {
  if (!app.automations || secrets.length > 0 || changed.length === 0) {
    return false;
  }
  if (app.settingsInGit?.otherChanges) return false;
  if (app.updates?.some(({ accepted }) => accepted)) return false;
  const find = (name: string) =>
    changed.find(({ path }) => path.endsWith(`/${name}`)) ?? {
      // The same on both sides.
      ...{ before: anyOther[name]!, after: anyOther[name]! },
    };
  const [settings, compose] = [find("app.toml"), find("compose.yaml")];
  const isKnown = changed.every((one) => one === settings || one === compose);
  return (
    isKnown &&
    differOnlyInAutomations(
      { settings: settings.before, compose: compose.before },
      { settings: settings.after, compose: compose.after },
    )
  );
}

const anyOther: Record<string, string> = {
  "app.toml": "",
  "compose.yaml": "services: {}",
};
