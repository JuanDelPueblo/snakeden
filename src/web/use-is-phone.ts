import { useSyncExternalStore } from "react";

/** The same width at which the sidebar gives way to the bottom bar. */
const query = matchMedia("(width < 48rem)");

export function useIsPhone(): boolean {
  return useSyncExternalStore(
    (listener) => {
      query.addEventListener("change", listener);
      return () => query.removeEventListener("change", listener);
    },
    () => query.matches,
  );
}
