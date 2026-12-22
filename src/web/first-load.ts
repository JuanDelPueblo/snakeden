/**
 * Runs before the app and stands on its own, because it is for the moment when the app itself or its
 * styles don't arrive. Without it, the page would stay blank. `scripts/build.ts` puts it into the page.
 */
import { reloadOnce } from "@/web/reload.ts";

addEventListener(
  "error",
  async ({ target }) => {
    const isApp = target instanceof HTMLScriptElement;
    const isStyle =
      target instanceof HTMLLinkElement && target.rel === "stylesheet";
    if (!isApp && !isStyle) return;
    // Without its styles, the app is ugly but works.
    if ((await reloadOnce()) || !isApp) return;
    // The app would set the theme. Its background follows the device already.
    const isDark = matchMedia("(prefers-color-scheme: dark)").matches;
    document.documentElement.classList.add(isDark ? "dark" : "light");
    const text = document.createElement("h1");
    text.textContent = "Couldn't open SnakeDen";
    text.className = "font-medium";
    const button = document.createElement("button");
    button.textContent = "Reload page";
    button.className =
      "h-11 rounded-lg bg-primary px-4 font-medium text-primary-foreground";
    button.addEventListener("click", () => location.reload());
    const message = document.createElement("main");
    message.className =
      "flex min-h-dvh flex-col items-center justify-center gap-3 px-4";
    message.append(text, button);
    document.getElementById("root")?.replaceChildren(message);
  },
  // A file that doesn't arrive tells only its own element.
  true,
);
