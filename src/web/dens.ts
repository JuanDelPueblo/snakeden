import { useDen } from "@/web/live.ts";

/** Whether this page comes from a home den, which leaves some things to the main one. */
export function useIsHome(): boolean {
  return useDen("dens")?.role === "home";
}

/** The same page in the other den. */
export const inOtherDen = (url: string): string =>
  url + location.pathname + location.search;
