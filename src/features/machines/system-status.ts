import type { MachineSystem, SystemUpdates } from "@/core/types.ts";

/** The one state that the system card leads with. The updates of Debian have a place of their own. */
export type SystemState =
  { kind: "restart-needed"; since: string } | { kind: "current" };

export const systemState = ({
  restartNeededSince,
}: Pick<MachineSystem, "restartNeededSince">): SystemState =>
  restartNeededSince
    ? { kind: "restart-needed", since: restartNeededSince }
    : { kind: "current" };

/** "3 updates", or "1 security update" */
export const countUpdates = (count: number, isSecurity = false) =>
  `${count} ${isSecurity ? "security " : ""}${count === 1 ? "update" : "updates"}`;

/** What the tab of a system says about its updates. */
export function updatesNews(
  updates: SystemUpdates | undefined,
): string | undefined {
  const { debian } = updates ?? {};
  if (debian?.waiting.some(({ isSecurity }) => isSecurity)) {
    return "Security update";
  }
  return debian?.count ? "Update" : undefined;
}
