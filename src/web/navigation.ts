import { navigate } from "wouter/use-browser-location";

let path = location.pathname;
let navigated = false;

// wouter turns every change of address into one of these events.
for (const type of ["pushState", "replaceState", "popstate"]) {
  addEventListener(type, () => {
    if (location.pathname === path) return;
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

/** Opens a page of the app, or another site in a new tab. */
export function open(address: string) {
  if (address.startsWith("/")) navigate(address);
  else window.open(address, "_blank", "noopener,noreferrer");
}
