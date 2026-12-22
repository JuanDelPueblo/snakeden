import { useCallback, useEffect, useState } from "react";
import { Problem } from "@/core/drivers.ts";
import type { Machine } from "@/core/types.ts";
import { load, Refusal } from "@/web/api.ts";
import type { AnswerMistake, CatalogEntry, InstallForm } from "./shared.ts";

/** Something that a page reads once from the den. Without a path, nothing is read. */
function useLoaded<T>(path: string | undefined) {
  const [loaded, setLoaded] = useState<{ path: string; value: T }>();
  const [problem, setProblem] = useState<string>();
  const [tries, setTries] = useState(0);

  useEffect(() => {
    if (path === undefined) return;
    const leaving = new AbortController();
    setProblem(undefined);
    load<T>(path, leaving.signal).then(
      (value) => setLoaded({ path, value }),
      (error: unknown) => {
        if (leaving.signal.aborted) return;
        setProblem(
          error instanceof Problem ? error.message : "Try again in a moment.",
        );
      },
    );
    return () => leaving.abort();
  }, [path, tries]);

  const reload = useCallback(() => setTries((count) => count + 1), []);
  const value = loaded?.path === path ? loaded?.value : undefined;
  return { value, problem, reload };
}

export function useCatalog(isWanted = true) {
  const { value, ...rest } = useLoaded<{ templates: CatalogEntry[] }>(
    isWanted ? "/api/install/catalog" : undefined,
  );
  return { templates: value?.templates, ...rest };
}

/**
 * The entry that an app was made from. The live state doesn't name it, but nothing else in the catalog has
 * the same picture. The picture can come in several kinds of files.
 */
export function useEntryOf(icon: string | undefined, isWanted: boolean) {
  const { templates } = useCatalog(isWanted && icon !== undefined);
  const nameOf = (address = "") =>
    address
      .split("/")
      .at(-1)
      ?.replace(/\.\w+$/, "");
  return templates?.find(
    (one) => one.icon && nameOf(one.icon) === nameOf(icon),
  );
}

export function useSite(machineId: string | undefined) {
  const { value, ...rest } = useLoaded<InstallForm>(
    machineId &&
      `/api/install/site?${new URLSearchParams({ machine: machineId })}`,
  );
  return { site: value, ...rest };
}

/** The wrong answers that the den refused a request for. */
export function mistakesIn(error: Problem): AnswerMistake[] | undefined {
  if (!(error instanceof Refusal) || error.status !== 422) return undefined;
  const { mistakes } = (error.reply ?? {}) as { mistakes?: AnswerMistake[] };
  return mistakes && mistakes.length > 0 ? mistakes : undefined;
}

export const canInstall = ({ capabilities }: Machine) =>
  capabilities.includes("installs");
