import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import { PlugZapIcon } from "lucide-react";
import { type RefObject, useEffect, useRef, useState } from "react";
import { useParams } from "wouter";
import type { Vm } from "@/core/types.ts";
import { ProblemNote } from "@/web/components/notes.tsx";
import { PageHeader } from "@/web/components/page-header.tsx";
import { Card } from "@/web/components/section-card.tsx";
import { CardSkeleton } from "@/web/components/skeletons.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import { useDen } from "@/web/live.ts";
import { NotFoundScreen } from "@/web/not-found.tsx";
import { vmPath } from "@/web/paths.ts";

export default function ConsoleScreen() {
  const { machine, name } = useParams<{ machine: string; name: string }>();
  const id = `${machine}/${name}`;
  const vms = useDen("vms");
  const vm = vms?.find((one) => one.id === id);
  if (vms && !vm) {
    return (
      <NotFoundScreen
        title="VM not found"
        back={{ href: "/vms", label: "Go to VMs" }}
      />
    );
  }
  return (
    <>
      <PageHeader
        title={vm ? `${vm.name} console` : "Console"}
        back={{ href: vmPath(id), label: vm?.name ?? "VM" }}
      />
      {vm ? <Console key={id} vm={vm} /> : <CardSkeleton cards={1} />}
    </>
  );
}

const TOUCH_KEYS = [
  { label: "Esc", text: "\x1b" },
  { label: "Tab", text: "\t" },
  { label: "Ctrl+C", text: "\x03" },
  { label: "↑", text: "\x1b[A", ariaLabel: "Up arrow" },
  { label: "↓", text: "\x1b[B", ariaLabel: "Down arrow" },
  { label: "Enter", text: "\r" },
] as const;

function Console({ vm: { id, name } }: { vm: Vm }) {
  /** Another number is another try. */
  const [tries, setTries] = useState(0);
  const [end, setEnd] = useState<{ problem?: string }>();
  const place = useRef<HTMLDivElement>(null);
  const sendKey = useRef<((text: string) => void) | undefined>(undefined);

  useEffect(() => {
    setEnd(undefined);
    return openConsole(id, name, place.current!, setEnd, sendKey);
  }, [id, name, tries]);

  return (
    <div className="flex flex-col gap-4">
      {end && (
        <div role="status">
          <ProblemNote
            level="info"
            title="The console is closed"
            action={
              <Button
                size="sm"
                variant="outline"
                onClick={() => setTries((count) => count + 1)}
              >
                <PlugZapIcon />
                Open again
              </Button>
            }
          >
            {end.problem}
          </ProblemNote>
        </div>
      )}
      <Card variant="panel" className="border-border/80 bg-black p-2">
        <div
          ref={place}
          role="group"
          aria-label={`${name} console`}
          className="h-[calc(100dvh-var(--top-chrome)-var(--bottom-bar)-15.5rem)] min-h-56 overflow-hidden pointer-coarse:h-[calc(100dvh-var(--top-chrome)-var(--bottom-bar)-19rem)]"
        />
      </Card>
      <div className="hidden flex-wrap gap-1.5 pointer-coarse:flex">
        {TOUCH_KEYS.map((key) => (
          <Button
            key={key.label}
            type="button"
            variant="outline"
            disabled={end !== undefined}
            aria-label={"ariaLabel" in key ? key.ariaLabel : undefined}
            className="h-11 min-w-11 px-3 font-mono text-xs"
            onClick={() => sendKey.current?.(key.text)}
          >
            {key.label}
          </Button>
        ))}
      </div>
      <p className="text-muted-foreground">
        Nothing there? Press Enter to wake it up.
      </p>
    </div>
  );
}

/** Keeps a terminal and its line to the VM together. The answer closes both. */
function openConsole(
  id: string,
  name: string,
  place: HTMLElement,
  ended: (end: { problem?: string }) => void,
  sendKey: RefObject<((text: string) => void) | undefined>,
): () => void {
  const terminal = new Terminal({
    cursorBlink: true,
    fontSize: window.innerWidth < 640 ? 12 : 14,
    fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
    theme: { background: "#000000" },
    screenReaderMode: true,
  });
  const fit = new FitAddon();
  terminal.loadAddon(fit);
  terminal.open(place);
  terminal.textarea?.setAttribute("aria-label", `Type into ${name}`);
  fit.fit();
  terminal.focus();

  const { cols, rows } = terminal;
  const query = new URLSearchParams({
    ...{ id, columns: String(cols), rows: String(rows) },
  });
  const line = new WebSocket(`/api/vms/console?${query}`);
  line.binaryType = "arraybuffer";
  let isLeaving = false;
  let problem: string | undefined;
  line.onmessage = ({ data }) => {
    if (typeof data === "string") problem = JSON.parse(data).problem;
    else terminal.write(new Uint8Array(data as ArrayBuffer));
  };
  line.onclose = () => {
    terminal.options.disableStdin = true;
    terminal.options.cursorBlink = false;
    if (!isLeaving) ended({ problem });
  };
  const isOpen = () => line.readyState === WebSocket.OPEN;
  const bytes = new TextEncoder();
  const sendText = (text: string) => {
    // A long text that somebody pastes goes in pieces.
    for (let at = 0; isOpen() && at < text.length; at += 4096) {
      line.send(bytes.encode(text.slice(at, at + 4096)));
    }
  };
  terminal.onData(sendText);
  sendKey.current = (text) => {
    sendText(text);
    terminal.focus();
  };
  terminal.onResize(({ cols, rows }) => {
    if (isOpen()) line.send(JSON.stringify({ columns: cols, rows }));
  });
  const watcher = new ResizeObserver(() => fit.fit());
  watcher.observe(place);

  return () => {
    isLeaving = true;
    sendKey.current = undefined;
    watcher.disconnect();
    line.close();
    terminal.dispose();
  };
}
