import { lazy, Suspense, useEffect, useState } from "react";
import { Route, Switch } from "wouter";
import { keepSubscribed } from "@/features/notifications/this-device.ts";
import { ConfirmDialog } from "@/web/components/confirm.tsx";
import { ScreenBoundary } from "@/web/components/screen-boundary.tsx";
import { Skeleton } from "@/web/components/ui/skeleton.tsx";
import { Toaster } from "@/web/components/ui/toast.tsx";
import { ConnectionNote } from "@/web/connection-note.tsx";
import { Header } from "@/web/header.tsx";
import { useLive } from "@/web/live.ts";
import { LoginScreen } from "@/web/login.tsx";
import { BottomBar, Sidebar } from "@/web/navigation-bars.tsx";
import { NotFoundScreen } from "@/web/not-found.tsx";
import { loadPart, startServiceWorker } from "@/web/pwa.ts";
import { routes } from "@/web/routes.tsx";

const loadPalette = () => import("@/web/palette.tsx");
const Palette = lazy(() => loadPart(loadPalette));

export function App() {
  const session = useLive("session");
  useEffect(startServiceWorker, []);
  return (
    <Toaster limit={3}>
      {/* The login takes the place of the page and leaves the address alone, so the person ends up
      where they were. Nothing is drawn until it is known which of the two it is. */}
      {session === "in" && <Shell />}
      {session === "out" && <LoginScreen />}
    </Toaster>
  );
}

function isTyping(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    (target.isContentEditable || target.matches("input, textarea, select"))
  );
}

/** Another dialog keeps the keyboard to itself. A toast has the same role, but covers nothing. */
const isCovered = () =>
  document.querySelector(
    ":is([role=dialog], [role=alertdialog]):not([data-slot=toast])",
  ) !== null;

function Shell() {
  const [searching, setSearching] = useState(false);
  const [paletteWanted, setPaletteWanted] = useState(false);

  function preloadPalette() {
    if (paletteWanted) return;
    void loadPalette().then(
      () => setPaletteWanted(true),
      () => {},
    );
  }

  function openSearch() {
    setPaletteWanted(true);
    setSearching(true);
  }

  // Whatever goes wrong here, Settings shows it.
  useEffect(() => void keepSubscribed().catch(() => {}), []);

  // There ahead of time, so that no letter typed right after Ctrl+K gets lost.
  useEffect(() => {
    const timer = setTimeout(
      () =>
        loadPalette().then(
          () => setPaletteWanted(true),
          () => {},
        ),
      1000,
    );
    return () => clearTimeout(timer);
  }, []);

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "/" && !isTyping(event.target)) {
        if (isCovered()) return;
        event.preventDefault();
        openSearch();
        return;
      }
      if (event.key.toLowerCase() !== "k" || event.altKey || event.shiftKey) {
        return;
      }
      if (!event.metaKey && !event.ctrlKey) return;
      event.preventDefault();
      if (searching) setSearching(false);
      else if (!isCovered()) openSearch();
    }
    addEventListener("keydown", onKeyDown);
    return () => removeEventListener("keydown", onKeyDown);
  }, [searching]);

  return (
    <>
      <a
        href="#content"
        className="fixed top-[calc(var(--top-chrome)+0.5rem)] left-2 z-50 -translate-y-[calc(var(--top-chrome)+4rem)] rounded-lg bg-primary px-4 py-2 font-medium text-primary-foreground focus:translate-y-0"
      >
        Skip to content
      </a>
      <div className="flex min-h-[calc(100dvh-var(--top-chrome))]">
        <Sidebar />
        <div className="flex min-w-0 grow flex-col pr-(--docked-panel) pb-(--bottom-bar)">
          <div className="sticky top-(--top-chrome) z-30 border-b border-border/50 bg-background/90 pt-[env(safe-area-inset-top)] backdrop-blur-md">
            <Header onSearch={openSearch} onSearchIntent={preloadPalette} />
            <ConnectionNote />
          </div>
          <main
            id="content"
            tabIndex={-1}
            className="mx-auto w-full max-w-6xl grow px-4 pt-3 pb-10 outline-none md:px-8 md:pt-4"
          >
            <ScreenBoundary>
              <Suspense>
                <Switch>
                  {routes.map(({ path, Screen }) => (
                    <Route key={path} path={path}>
                      <Screen />
                    </Route>
                  ))}
                  <Route>
                    <NotFoundScreen />
                  </Route>
                </Switch>
              </Suspense>
            </ScreenBoundary>
          </main>
        </div>
      </div>
      <BottomBar />
      <ConfirmDialog />
      {paletteWanted && (
        <Suspense
          fallback={
            searching ? (
              <div
                role="dialog"
                aria-label="Search"
                aria-busy="true"
                className="fixed inset-0 z-50 bg-scrim"
              >
                <div className="fixed top-[max(calc(var(--top-chrome)+1rem),env(safe-area-inset-top))] left-1/2 w-full max-w-[calc(100%-2rem)] -translate-x-1/2 rounded-xl border bg-popover p-3 shadow-md sm:max-w-xl md:top-[14vh]">
                  <Skeleton className="h-11 w-full rounded-lg" aria-hidden />
                  <div className="mt-3 space-y-2" aria-hidden>
                    <Skeleton className="h-8 w-full rounded-lg" />
                    <Skeleton className="h-8 w-3/4 rounded-lg" />
                  </div>
                </div>
              </div>
            ) : null
          }
        >
          <Palette open={searching} onOpenChange={setSearching} />
        </Suspense>
      )}
    </>
  );
}
