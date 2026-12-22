import { useSyncExternalStore } from "react";

export type Theme = "device" | "light" | "dark";

const storageKey = "theme";
const deviceIsDark = matchMedia("(prefers-color-scheme: dark)");
const listeners = new Set<() => void>();

function readTheme(): Theme {
  const stored = localStorage.getItem(storageKey);
  return stored === "light" || stored === "dark" ? stored : "device";
}

/** Puts the chosen theme on the page. Runs before the first render, so the page never flashes. */
export function applyTheme() {
  const theme = readTheme();
  const dark = theme === "device" ? deviceIsDark.matches : theme === "dark";
  const root = document.documentElement;
  root.classList.toggle("dark", dark);
  root.classList.toggle("light", !dark);
  document
    .querySelector('meta[name="theme-color"]')
    ?.setAttribute("content", dark ? "#0d110f" : "#f6f8f6");
  for (const listener of listeners) listener();
}

export function setTheme(theme: Theme) {
  if (theme === "device") localStorage.removeItem(storageKey);
  else localStorage.setItem(storageKey, theme);
  applyTheme();
}

export function useTheme(): Theme {
  return useSyncExternalStore((listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }, readTheme);
}

deviceIsDark.addEventListener("change", applyTheme);
// Another tab changed the theme.
window.addEventListener("storage", (event) => {
  if (event.key === storageKey) applyTheme();
});
