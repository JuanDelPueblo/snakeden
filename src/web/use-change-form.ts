import { useEffect, useState } from "react";
import { Problem } from "@/core/drivers.ts";
import type { Operation } from "@/core/types.ts";
import { send } from "@/web/api.ts";
import { confirm } from "@/web/components/confirm.tsx";
import { useDen } from "@/web/live.ts";
import { leaveTo, useLeaveQuestion } from "@/web/navigation.ts";

/**
 * For a page with a form that starts a change: it stays while the change runs, shows what goes wrong, and
 * leaves for `next` when it's done. `isTouched` is whether somebody would lose what they have typed.
 */
export function useChangeForm(
  isTouched: boolean,
  back: string,
  /** Where to go afterwards. Usually that is `back`. With `false`, the page stays and shows something else. */
  next: string | false = back,
) {
  const [problem, setProblem] = useState<string>();
  const [pending, setPending] = useState(false);
  const [operationId, setOperationId] = useState<string>();
  const operation = useDen("operations")?.find(({ id }) => id === operationId);
  const isDone = operation?.status === "succeeded";
  const isRunning =
    operationId !== undefined &&
    (operation === undefined || operation.status === "running");

  const isOver = isDone && next !== false;
  useLeaveQuestion(isTouched && !isOver && !isRunning, back, (leave) =>
    confirm({
      title: "Leave without saving?",
      action: "Leave page",
      run: async () => leave(),
    }),
  );
  useEffect(() => {
    if (isDone && next !== false) leaveTo(next);
  }, [isDone, next]);

  async function submit<T extends Operation = Operation>(
    path: string,
    body: unknown,
  ): Promise<T | undefined> {
    if (pending || isRunning) return undefined;
    setPending(true);
    setProblem(undefined);
    try {
      const started = await send<T>(path, body);
      setOperationId(started.id);
      return started;
    } catch (error) {
      if (!(error instanceof Problem)) throw error;
      setProblem(error.message);
      return undefined;
    } finally {
      setPending(false);
    }
  }
  return { submit, problem, operation, isDone, isBusy: pending || isRunning };
}
