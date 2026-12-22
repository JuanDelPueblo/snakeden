import { navigate } from "wouter/use-browser-location";

let path = location.pathname;
let navigated = false;
/** The page that led to this one, as long as going back leads there. */
let cameFrom: string | undefined;

// wouter turns every change of address into one of these events.
for (const type of ["pushState", "replaceState", "popstate"]) {
  addEventListener(type, () => {
    if (location.pathname === path) return;
    cameFrom = type === "pushState" ? path : undefined;
    path = location.pathname;
    navigated = true;
    // The browser itself restores the place when a person goes back.
    if (type === "pushState") scrollTo(0, 0);
  });
}

/** Says once per navigation that a new page has come up. */
export function takeNavigation(): boolean {
  const taken = navigated;
  navigated = false;
  return taken;
}

/**
 * Goes back in the history if that leads to this page, which then is as the person left it, with its
 * filter and its place. Answers false when it doesn't.
 */
export function goBackTo(page: string): boolean {
  // An address with something behind it may have a step of its own, such as open logs.
  if (cameFrom !== page || location.search !== "") return false;
  history.back();
  return true;
}

/** Opens a page of the app, or another site in a new tab. */
export function open(address: string) {
  if (address.startsWith("/")) navigate(address);
  else window.open(address, "_blank", "noopener,noreferrer");
}
