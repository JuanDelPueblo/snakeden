import { useSyncExternalStore } from "react";
import { ProblemNote } from "@/web/components/notes.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import { useDen } from "@/web/live.ts";
import { recall, remember, removedMachinesKey } from "@/web/storage.ts";

/** What is left to do once a machine is gone. Its page can't say it anymore. */
type Farewell = {
  id: string;
  name: string;
  /** SnakeDen's program is still on it. */
  hasProgram: boolean;
  hasHome: boolean;
};

const listeners = new Set<() => void>();
const readText = () => recall(removedMachinesKey) ?? "[]";

function write(change: (all: Farewell[]) => Farewell[]) {
  const all = change(parse(readText()));
  remember(removedMachinesKey, all.length ? JSON.stringify(all) : undefined);
  for (const listener of listeners) listener();
}

function parse(text: string): Farewell[] {
  try {
    const all: unknown = JSON.parse(text);
    return Array.isArray(all) ? all : [];
  } catch {
    return [];
  }
}

/** Can come before the machine is gone, because nobody sees it until then. */
export const sayFarewell = (next: Farewell) =>
  write((all) => [...all.filter(({ id }) => id !== next.id), next]);

export function Farewells() {
  const text = useSyncExternalStore((listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }, readText);
  const machines = useDen("machines");
  if (!machines) return null;
  const gone = parse(text).filter(
    ({ id }) => !machines.some((one) => one.id === id),
  );
  return gone.map(({ id, name, hasProgram, hasHome }) => (
    <ProblemNote
      key={id}
      level="info"
      className="mb-4"
      title={`After removing ${name}`}
      action={
        <Button
          size="sm"
          variant="outline"
          aria-label={`Hide note about ${name}`}
          onClick={() => write((all) => all.filter((one) => one.id !== id))}
        >
          Hide note
        </Button>
      }
    >
      <div className="flex max-w-prose flex-col gap-2">
        {hasProgram && (
          <>
            <p>
              SnakeDen's program is still on it. To remove the program, run this
              on the machine:
            </p>
            <code className="block rounded-lg bg-background px-3 py-2 font-mono text-[0.8125rem] [overflow-wrap:anywhere] select-all">
              sudo snakeden leave
            </code>
          </>
        )}
        <p>
          If somebody else may have the machine, replace its tokens for GitHub,
          Cloudflare, backups and registries
          {hasHome && ", and the password and the session key of this den"}.
        </p>
      </div>
    </ProblemNote>
  ));
}
