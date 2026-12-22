import type { App, AppAction, AppService } from "@/core/types.ts";
import { joinNames, type Part, partsOf } from "@/web/apps.ts";

/**
 * What an action does to the parts that people know by other names, for the question before it. A part
 * that is stopped already doesn't stop again.
 */
export function alsoAffected(app: App, action: AppAction): string | undefined {
  const stateOf = (service: string) =>
    app.services.find(({ name }) => name === service)?.state;
  const names = partsOf(app)
    .filter(({ label }) => label !== app.name)
    .filter(
      ({ tile }) => action !== "stop" || stateOf(tile.service) !== "stopped",
    )
    .map(({ label }) => label);
  if (names.length === 0) return undefined;
  const verb = names.length === 1 ? `${action}s` : action;
  return `${joinNames(names)} ${verb} too.`;
}

/** Whether an action takes something away from people who use the app right now. */
export function interrupts(app: App, action: AppAction): boolean {
  return action !== "start" && app.state !== "stopped";
}

/** An app that someone stopped on purpose is fine. */
export function needsAttention({ state }: App): boolean {
  return state === "unhealthy" || state === "partial";
}

/** The part of an image's address that says something to a person: its name and version. */
export function readImage(image: string): { name: string; version?: string } {
  const [address = ""] = image.split("@");
  const last = address.split("/").at(-1) ?? "";
  const [name = "", version] = last.split(":");
  return { name, version: version || undefined };
}

/** One row for each part, then one for each service that isn't a part. */
export function serviceRows(app: App): { service?: AppService; part?: Part }[] {
  const parts = partsOf(app);
  const named = new Set(parts.map(({ tile }) => tile.service));
  return [
    ...parts.map((part) => ({
      part,
      service: app.services.find(({ name }) => name === part.tile.service),
    })),
    ...app.services
      .filter(({ name }) => !named.has(name))
      .map((service) => ({ service })),
  ];
}
