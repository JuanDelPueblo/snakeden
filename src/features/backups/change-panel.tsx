import { type ReactNode, useEffect, useRef, useState } from "react";
import type { Operation } from "@/core/types.ts";
import { send } from "@/web/api.ts";
import { ProblemNote } from "@/web/components/notes.tsx";
import { OperationProgress } from "@/web/components/operation-progress.tsx";
import { Card } from "@/web/components/section-card.tsx";
import { CardSkeleton } from "@/web/components/skeletons.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import { useDen } from "@/web/live.ts";
import { useLoaded } from "@/web/use-loaded.ts";

export type StartChange = (data: Record<string, unknown>) => Promise<void>;

/** A successful switch changes both the disk and the copy destination. Load both again from Git. */
export function ChangePanel<T>({
  path,
  query,
  target,
  kind,
  children,
}: {
  path: string;
  query: Record<string, string>;
  target: string;
  kind: "backup" | "vm";
  children: (value: T, start: StartChange) => ReactNode;
}) {
  const operations = useDen("operations");
  const running = operations?.find(
    (one) =>
      one.status === "running" &&
      (kind === "vm"
        ? ["restore-vm", "rollback-vm"].includes(one.action)
        : one.action === "change-backup-selection") &&
      one.target.kind === kind &&
      one.target.id === target,
  );
  const [started, setStarted] = useState<Operation>();
  // Follow a running operation after a reload too. The POST can also finish before the first live event.
  if (running && running.id !== started?.id) setStarted(running);
  const current =
    running ??
    (started && (operations?.find((one) => one.id === started.id) ?? started));
  const result = useRef<HTMLDivElement>(null);
  useEffect(() => {
    result.current?.focus({ preventScroll: true });
    result.current?.scrollIntoView({ block: "nearest" });
  }, [current?.id]);
  const start: StartChange = async (data) =>
    setStarted(await send<Operation>(path, data));
  return (
    <div className="flex max-w-2xl flex-col gap-4">
      {current && (
        <div
          tabIndex={-1}
          ref={result}
          className="scroll-my-5 rounded-2xl outline-none [overflow-wrap:anywhere]"
        >
          <Card variant="panel" className="p-4">
            <OperationProgress operation={current} collapseSuccess />
          </Card>
        </div>
      )}
      {current?.status !== "running" && (
        <Choices<T>
          key={current?.id}
          url={`${path}?${new URLSearchParams(query)}`}
        >
          {(value) => children(value, start)}
        </Choices>
      )}
    </div>
  );
}

function Choices<T>({
  url,
  children,
}: {
  url: string;
  children: (value: T) => ReactNode;
}) {
  const { value, problem, again } = useLoaded<T>(url);
  if (problem)
    return (
      <ProblemNote
        action={
          <Button variant="outline" size="sm" onClick={again}>
            Try again
          </Button>
        }
      >
        {problem}
      </ProblemNote>
    );
  return value === undefined ? <CardSkeleton /> : children(value);
}
