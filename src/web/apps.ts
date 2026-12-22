/** What to call an app and its parts. */
import type { App, AppLink } from "@/core/types.ts";

/** A link to a part of the app that people know by its own name. */
export type Part = AppLink & { tile: NonNullable<AppLink["tile"]> };

export function partsOf(app: App): Part[] {
  return app.links.filter((link): link is Part => link.tile !== undefined);
}

/** What people call a service: the name of its part, where it has one. */
export function serviceLabel(app: App, service: string): string {
  return (
    partsOf(app).find(({ tile }) => tile.service === service)?.label ?? service
  );
}

const together = new Intl.ListFormat("en-GB", { type: "conjunction" });

export function joinNames(names: string[]): string {
  return together.format(names);
}

/** The line below the name of an app. The parts that people look for say more than a description. */
export function describeApp(app: App): string | undefined {
  const parts = partsOf(app).map(({ label }) => label);
  return parts.length > 0 ? joinNames(parts) : app.description;
}
