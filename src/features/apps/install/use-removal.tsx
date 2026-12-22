import { useState } from "react";
import { Problem } from "@/core/drivers.ts";
import type { Install } from "@/core/types.ts";
import { load, send } from "@/web/api.ts";
import { confirm } from "@/web/components/confirm.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import { toast } from "@/web/components/ui/toast.tsx";
import { formatBytes } from "@/web/format.ts";
import { leaveTo } from "@/web/navigation.ts";
import { appPath } from "@/web/paths.ts";
import type { ContinueRequest, Removal } from "./shared.ts";

/** Takes away what an install left behind. Each way first asks the den what that would be. */
export function useRemoval({ id, name }: Pick<Install, "id" | "name">) {
  const [pending, setPending] = useState(false);

  async function look(next: (removal: Removal) => unknown) {
    setPending(true);
    try {
      await next(
        await load<Removal>(`/api/apps/removal?${new URLSearchParams({ id })}`),
      );
    } catch (error) {
      if (!(error instanceof Problem)) throw error;
      if (error.status !== 401) {
        toast.add({ type: "error", title: error.message });
      }
    } finally {
      setPending(false);
    }
  }

  /** For data that can't be deleted here, so that its entry doesn't stay for ever. */
  function askForget({ data, forget }: Removal) {
    confirm({
      title: `Remove ${name} from the list?`,
      description: [data?.keptBecause, forget].filter(Boolean).join(" "),
      action: "Remove from list",
      run: async () => {
        await send("/api/install/forget", { id });
        toast.add({ type: "success", title: `${name} removed from the list` });
        // Nothing is left at the address of its page.
        if (location.pathname === appPath(id)) leaveTo("/apps");
      },
    });
  }

  function askDelete(removal: Removal) {
    const { id: seen, data, secrets, forget } = removal;
    if (data?.keptBecause) {
      if (forget) return askForget(removal);
      toast.add({
        type: "error",
        title: `Couldn't delete the data of ${name}`,
        description: data.keptBecause,
      });
      return;
    }
    confirm({
      title: `Delete the data of ${name}?`,
      description: [
        data?.bytes && `This deletes ${formatBytes(data.bytes)}.`,
        secrets > 0 && "Its passwords go too.",
        "This can't be undone.",
      ]
        .filter(Boolean)
        .join(" "),
      // It has failed before, and may do so again.
      details: forget && (
        <Button variant="outline" onClick={() => askForget(removal)}>
          Remove from list instead
        </Button>
      ),
      action: "Delete data",
      destructive: true,
      run: () => send("/api/apps/remove", { id, seen, deleteData: true }),
    });
  }

  return {
    pending,
    deleteData: () => look(askDelete),
    /** Goes on with a removal that stopped. Only data that is still to be deleted needs another yes. */
    goOn: () =>
      look((removal) =>
        removal.forget ||
        (removal.data?.bytes !== undefined && !removal.data.keptBecause)
          ? askDelete(removal)
          : send("/api/install/continue", { id } satisfies ContinueRequest),
      ),
    /** Removes an install that stopped. `ask` opens the question about everything that it made. */
    remove: (ask: () => void) =>
      look((removal) => (removal.forget ? askForget(removal) : ask())),
  };
}
