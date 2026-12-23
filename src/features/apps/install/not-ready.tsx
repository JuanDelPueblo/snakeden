import { useDen } from "@/web/live.ts";
import { whyNotReady } from "./shared.ts";

/** Why machines that were added here are missing where an app is installed. Text, or nothing. */
export function NotReady() {
  const reasons = (useDen("machines") ?? []).flatMap(
    (machine) => whyNotReady(machine) ?? [],
  );
  return reasons.length > 0 ? reasons.join(" ") : null;
}
