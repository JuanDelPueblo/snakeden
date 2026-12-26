import type { Machine } from "@/core/types.ts";
import { useResult } from "@/web/components/recent-changes.tsx";
import { useDen } from "@/web/live.ts";
import { useOutdated } from "@/web/problems.ts";

/** Machines that the person has just thrown out here. Their page closes when they are gone. */
export const thrownOut = new Set<string>();

/** What is being done to a machine, and whether anything can be done to it now. */
export function useMachineChange({ id, system }: Machine) {
  // Waiting for app reports after a restart still allows a rollback.
  const running = useDen("operations")?.find(
    ({ target, status, action }) =>
      target.kind === "machine" &&
      target.id === id &&
      status === "running" &&
      action !== "check",
  );
  const result = useResult(id);
  const outdated = useOutdated(id);
  const operation = running ?? result;
  return {
    outdated,
    /** Nobody would hear the machine, or it must not be changed. */
    isClosed: outdated !== undefined || system?.problem !== undefined,
    isBusy: running !== undefined,
    /** The change that runs or has just ended, if it is one of these. */
    changeOf: (...actions: string[]) =>
      operation && actions.includes(operation.action) ? operation : undefined,
  };
}
