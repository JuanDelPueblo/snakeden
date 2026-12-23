import { lazy, Suspense, useEffect, useState } from "react";
import { Route, Switch } from "wouter";
import { keepSubscribed } from "@/features/notifications/this-device.ts";
import { ConfirmDialog } from "@/web/components/confirm.tsx";
import { ScreenBoundary } from "@/web/components/screen-boundary.tsx";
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
  if (searching && !paletteWanted) setPaletteWanted(true);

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
        setSearching(true);
        return;
      }
      if (event.key.toLowerCase() !== "k" || event.altKey || event.shiftKey) {
        return;
      }
      if (!event.metaKey && !event.ctrlKey) return;
      event.preventDefault();
      setSearching((open) => !open && !isCovered());
    }
    addEventListener("keydown", onKeyDown);
    return () => removeEventListener("keydown", onKeyDown);
  }, []);

  return (
    <>
      <a
        href="#content"
        className="fixed top-2 left-2 z-50 -translate-y-16 rounded-lg bg-primary px-4 py-2 font-medium text-primary-foreground focus:translate-y-0"
      >
        Skip to content
      </a>
      <div className="flex min-h-dvh">
        <Sidebar />
        <div className="flex min-w-0 grow flex-col pr-(--docked-panel) pb-(--bottom-bar)">
          <div className="sticky top-0 z-30 bg-background/90 pt-[env(safe-area-inset-top)] backdrop-blur-md">
            <Header onSearch={() => setSearching(true)} />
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
        <Suspense>
          <Palette open={searching} onOpenChange={setSearching} />
        </Suspense>
      )}
    </>
  );
}
