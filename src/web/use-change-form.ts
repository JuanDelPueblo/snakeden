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
  /** Where to go afterwards. Usually that is `back`. */
  next = back,
) {
  const [problem, setProblem] = useState<string>();
  const [pending, setPending] = useState(false);
  const [operationId, setOperationId] = useState<string>();
  const operation = useDen("operations")?.find(({ id }) => id === operationId);
  const isDone = operation?.status === "succeeded";
  const isRunning =
    operationId !== undefined &&
    (operation === undefined || operation.status === "running");

  useLeaveQuestion(isTouched && !isDone && !isRunning, back, (leave) =>
    confirm({
      title: "Leave without saving?",
      action: "Leave page",
      run: async () => leave(),
    }),
  );
  useEffect(() => {
    if (isDone) leaveTo(next);
  }, [isDone, next]);

  async function submit(path: string, body: unknown): Promise<void> {
    if (pending || isRunning) return;
    setPending(true);
    setProblem(undefined);
    try {
      setOperationId((await send<Operation>(path, body)).id);
    } catch (error) {
      if (!(error instanceof Problem)) throw error;
      setProblem(error.message);
    } finally {
      setPending(false);
    }
  }
  return { submit, problem, operation, isBusy: pending || isRunning };
}
