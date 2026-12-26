import { useCallback, useEffect, useState } from "react";
import { Problem } from "@/core/drivers.ts";
import type { Machine } from "@/core/types.ts";
import { load } from "@/web/api.ts";
import type { CatalogEntry, InstallSite } from "./shared.ts";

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

export function useCatalog() {
  const { value, ...rest } = useLoaded<{
    templates: CatalogEntry[];
    needsGitHub?: boolean;
  }>("/api/install/catalog");
  return {
    templates: value?.templates,
    needsGitHub: value?.needsGitHub,
    ...rest,
  };
}

export function useSite(machineId: string | undefined) {
  const { value, ...rest } = useLoaded<InstallSite>(
    machineId &&
      `/api/install/site?${new URLSearchParams({ machine: machineId })}`,
  );
  return { site: value, ...rest };
}

/** Machines that run apps. */
export const canInstall = ({ capabilities }: Machine) =>
  capabilities.includes("apps");
