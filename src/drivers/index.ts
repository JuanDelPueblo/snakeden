import type { Driver } from "../core/drivers.ts";
import type { Settings } from "../core/settings.ts";
import type { Machine } from "../core/types.ts";
import { sampleHomelab } from "./sample/index.ts";
// DRIVER IMPORTS: add komodoDriver and trueNasDriver here once their folders exist.

/** The machines to show and the drivers that read them. */
export function connectSystems(settings: Settings): {
  machines: Pick<Machine, "id" | "name">[];
  drivers: Driver[];
} {
  if (settings.sample) return sampleHomelab(settings.sample);
  throw new Error("The drivers for real machines aren't part of this build.");
}
