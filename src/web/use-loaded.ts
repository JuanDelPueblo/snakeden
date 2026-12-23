import { useEffect, useState } from "react";
import { Problem } from "@/core/drivers.ts";
import { load } from "@/web/api.ts";

/** Loads something that isn't part of the live state, and loads it again when asked to. */
export function useLoaded<T>(path: string) {
  const [state, setState] = useState<{ value?: T; problem?: string }>({});
  const [tries, setTries] = useState(0);
  useEffect(() => {
    const leaving = new AbortController();
    load<T>(path, leaving.signal).then(
      (value) => setState({ value }),
      (error: unknown) => {
        if (leaving.signal.aborted) return;
        if (!(error instanceof Problem)) throw error;
        setState({ problem: error.message });
      },
    );
    return () => leaving.abort();
  }, [path, tries]);
  return {
    ...state,
    again() {
      setState({});
      setTries((count) => count + 1);
    },
  };
}
