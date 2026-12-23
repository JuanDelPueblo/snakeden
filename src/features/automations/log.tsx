import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Problem } from "@/core/drivers.ts";
import type { LogLine } from "@/core/types.ts";
import { load } from "@/web/api.ts";
import { ProblemNote } from "@/web/components/notes.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import { formatDate } from "@/web/format.ts";
import type { AutomationLog } from "./api.ts";

const againMs = 2_000;

/** What the last run has said, or the run of now, which goes on here. */
export function RunLog({
  id,
  name,
  running,
  /** Another one means that there is another log. */
  ranAt,
}: {
  id: string;
  name: string;
  running: boolean;
  ranAt?: string;
}) {
  const [lines, setLines] = useState<LogLine[]>();
  const [problem, setProblem] = useState<string>();
  const [tries, setTries] = useState(0);
  const box = useRef<HTMLDivElement>(null);
  /** Whoever has scrolled up wants to read there. */
  const isAtEnd = useRef(true);

  useEffect(() => {
    const leaving = new AbortController();
    let timer: Timer | undefined;
    async function read() {
      try {
        const path = `/api/automations/log?${new URLSearchParams({ id })}`;
        const answer = await load<AutomationLog>(path, leaving.signal);
        setLines(answer.lines);
        setProblem(undefined);
      } catch (error) {
        if (leaving.signal.aborted) return;
        if (!(error instanceof Problem)) throw error;
        setProblem(error.message);
      }
      if (running && !leaving.signal.aborted) {
        timer = setTimeout(() => void read(), againMs);
      }
    }
    void read();
    return () => {
      leaving.abort();
      clearTimeout(timer);
    };
  }, [id, running, ranAt, tries]);

  useLayoutEffect(() => {
    if (isAtEnd.current) box.current?.scrollTo(0, box.current.scrollHeight);
  }, [lines]);

  if (problem) {
    return (
      <ProblemNote
        title="Couldn't load the log"
        action={
          <Button
            size="sm"
            variant="outline"
            onClick={() => setTries(tries + 1)}
          >
            Try again
          </Button>
        }
      >
        {problem}
      </ProblemNote>
    );
  }
  if (!lines) return <p className="text-muted-foreground">Loading the log</p>;
  if (lines.length === 0) {
    return (
      <p className="text-muted-foreground">
        {running ? "It hasn't said anything yet." : "There is no log."}
      </p>
    );
  }
  return (
    <div
      ref={box}
      // Only something that takes the focus can be scrolled with the keyboard.
      tabIndex={0}
      role="region"
      aria-label={`Log of ${name}`}
      onScroll={({
        currentTarget: { scrollTop, scrollHeight, clientHeight },
      }) => {
        isAtEnd.current = scrollHeight - scrollTop - clientHeight < 20;
      }}
      className="max-h-[50dvh] overflow-auto rounded-xl border bg-background px-3 py-2 font-mono text-xs/5 outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      {lines.map(({ at, text }, i) => (
        <p
          key={i}
          title={at && formatDate(at)}
          className="[overflow-wrap:anywhere] whitespace-pre-wrap"
        >
          {text || " "}
        </p>
      ))}
    </div>
  );
}
