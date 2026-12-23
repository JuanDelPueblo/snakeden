import { useEffect, useRef, useSyncExternalStore } from "react";
import type { Machine, Operation } from "@/core/types.ts";
import { ProblemNote } from "@/web/components/notes.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import { useDen } from "@/web/live.ts";
import { recall, remember } from "@/web/storage.ts";

/** What is left to do once a machine is gone. Its page can't say it anymore. */
type Farewell = {
  id: string;
  name: string;
  /** SnakeDen's program is still on it. */
  hasProgram: boolean;
  hasHome: boolean;
  /** When somebody removed it, in milliseconds. */
  at: number;
};

const storageKey = "removed-machines";
/** The machine takes a moment until it's gone. */
const leavingMs = 60_000;

/** The browser keeps only a copy, for the next visit. */
let all = parse(recall(storageKey));
const listeners = new Set<() => void>();

function set(next: Farewell[]) {
  all = next;
  for (const listener of listeners) listener();
}

function change(next: Farewell[]) {
  if (next.length === 0 && all.length === 0) return;
  set(next);
  remember(storageKey, next.length > 0 ? JSON.stringify(next) : undefined);
}

function parse(text = "[]"): Farewell[] {
  try {
    const found: unknown = JSON.parse(text);
    return Array.isArray(found) ? found : [];
  } catch {
    return [];
  }
}

// Another tab has removed a machine, hidden a note or logged out.
window.addEventListener("storage", ({ key, newValue }) => {
  if (key === storageKey) set(parse(newValue ?? undefined));
});

const without = (id: string) => all.filter((one) => one.id !== id);

/** Can come before the machine is gone, because nobody sees it until then. */
export const sayFarewell = (next: Omit<Farewell, "at">) =>
  change([...without(next.id), { ...next, at: Date.now() }]);
export const forgetFarewell = (id: string) => change(without(id));
/** For a log-out. The end of a session isn't one: changing the password is part of what is left to do. */
export const forgetFarewells = () => change([]);

/** A machine that is still there, or there again, was removed at another time. */
function dropOld(machines: Machine[], operations: Operation[]) {
  const isOld = ({ id, at }: Farewell) =>
    machines.some((one) => one.id === id) &&
    Date.now() - at > leavingMs &&
    !operations.some(
      ({ action, status, target }) =>
        action === "remove" && status === "running" && target.id === id,
    );
  if (all.some(isOld)) change(all.filter((one) => !isOld(one)));
}

export function Farewells() {
  const notes = useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => all,
  );
  const machines = useDen("machines");
  const operations = useDen("operations");
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (machines) dropOld(machines, operations ?? []);
  }, [machines, operations]);
  if (!machines) return null;
  const gone = notes.filter(({ id }) => !machines.some((one) => one.id === id));

  function hide(id: string) {
    forgetFarewell(id);
    // The button is gone, and the keyboard needs another place.
    requestAnimationFrame(() =>
      (
        list.current?.querySelector("button") ??
        document.querySelector<HTMLElement>("h1")
      )?.focus({ preventScroll: true }),
    );
  }

  return (
    <div ref={list} className="flex flex-col gap-4 not-empty:mb-4">
      {gone.map(({ id, name, hasProgram, hasHome }) => (
        <ProblemNote
          key={id}
          level="info"
          title={`After removing ${name}`}
          action={
            <Button
              size="sm"
              variant="outline"
              aria-label={`Hide note about ${name}`}
              onClick={() => hide(id)}
            >
              Hide note
            </Button>
          }
        >
          <div className="flex max-w-prose flex-col gap-2">
            {hasProgram && (
              <>
                <p>
                  SnakeDen's program is still on it. To remove the program, run
                  this on the machine:
                </p>
                <code className="block rounded-lg bg-background px-3 py-2 font-mono text-[0.8125rem] [overflow-wrap:anywhere] select-all">
                  sudo snakeden leave
                </code>
              </>
            )}
            <p>
              If somebody else may have the machine, replace its tokens for
              GitHub, Cloudflare, backups and registries
              {hasHome && ", and the password and the session key of this den"}.
            </p>
          </div>
        </ProblemNote>
      ))}
    </div>
  );
}
