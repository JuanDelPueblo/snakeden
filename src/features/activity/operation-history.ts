import type { Operation } from "@/core/types.ts";
import { load } from "@/web/api.ts";
import { useDen, useLive } from "@/web/live.ts";
import { usePages } from "./pages.ts";

type Page = { operations: Operation[]; more: boolean };

const hasFailed = ({ status }: Operation) =>
  status === "failed" || status === "interrupted";

/** Newest first. Of two versions of the same operation, the live one is right. */
function joinHistory(
  live: Operation[],
  loaded: Operation[],
  failedOnly: boolean,
): Operation[] {
  const byId = new Map(
    [...loaded, ...live].map((operation) => [operation.id, operation]),
  );
  return [...byId.values()]
    .filter((operation) => !failedOnly || hasFailed(operation))
    .sort((a, b) => (a.id < b.id ? 1 : -1));
}

function loadPage(failedOnly: boolean, before?: string) {
  const query = new URLSearchParams();
  if (before) query.set("before", before);
  if (failedOnly) query.set("failed", "");
  return load<Page>(`/api/operations?${query}`);
}

/**
 * The live state has the newest operations, and the den gives the older ones in pages. What is
 * already on screen stays there when a page can't be loaded.
 */
export function useOperationHistory(failedOnly: boolean) {
  const live = useDen("operations");
  const { connected } = useLive();
  const pages = usePages<Operation, string>({
    version: String(failedOnly),
    // The live state soon drops an operation again, so the pages have to have it by then.
    revision: live?.[0]?.id,
    enabled: connected,
    load: async (before) => {
      const { operations, more } = await loadPage(failedOnly, before);
      return {
        entries: operations,
        next: more ? operations.at(-1)?.id : undefined,
      };
    },
  });
  const operations = joinHistory(live ?? [], pages.entries ?? [], failedOnly);
  const isKnown = pages.entries || pages.problem || !connected;
  return {
    ...pages,
    /** Undefined until it is known whether there are any. */
    entries: operations.length > 0 || isKnown ? operations : undefined,
  };
}
