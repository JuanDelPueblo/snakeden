import type { App, Operation } from "@/core/types.ts";
import { ProblemNote } from "@/web/components/notes.tsx";
import { useEntryOf } from "./load.ts";

/** What to do first with an app that was installed just now. */
export function FirstSteps({
  app,
  result,
}: {
  app: App;
  /** How a change ended that this page saw running. */
  result?: Operation;
}) {
  const isNew = result?.action === "install" && result.status !== "running";
  const entry = useEntryOf(app.icon, isNew);
  if (!isNew || !entry?.after) return null;
  return <ProblemNote level="info">{entry.after}</ProblemNote>;
}
