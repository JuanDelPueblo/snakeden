import {
  ArrowDownIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  CopyIcon,
  DownloadIcon,
  EllipsisVerticalIcon,
  SearchIcon,
  XIcon,
} from "lucide-react";
import {
  type CSSProperties,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";
import type { App } from "@/core/types.ts";
import { EmptyState, ProblemNote } from "@/web/components/notes.tsx";
import { Spinner } from "@/web/components/spinner.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/web/components/ui/dropdown-menu.tsx";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
} from "@/web/components/ui/input-group.tsx";
import { toast } from "@/web/components/ui/toast.tsx";
import { serviceLabel } from "./describe.ts";
import { type Line, mostLines } from "./log-buffer.ts";
import { LogChunk } from "./log-chunk.tsx";
import { useFiltered } from "./log-filter.ts";
import { type LogState, LogStream } from "./log-stream.ts";
import { searchPattern } from "./log-text.ts";
import { useFollowing } from "./use-following.ts";

const wrapKey = "log-wrap";
const formatCount = (count: number) => count.toLocaleString("en");

export function LogView({ app }: { app: App }) {
  const [stream] = useState(() => new LogStream(app.id));
  const log = useSyncExternalStore(stream.subscribe, stream.read);
  useEffect(() => stream.open(), [stream]);
  // The log ends when the app stops. It goes on when the app does something again.
  const { state } = app;
  useEffect(() => {
    if (stream.read().status === "ended" && state !== "stopped") {
      stream.connect();
    }
  }, [stream, state]);

  const [service, setService] = useState("");
  const [search, setSearch] = useState("");
  // Not `useDeferredValue`: new lines would interrupt its work again and again until none gets done.
  const [wanted, setWanted] = useState("");
  useEffect(() => {
    const timer = setTimeout(() => setWanted(search), search ? 150 : 0);
    return () => clearTimeout(timer);
  }, [search]);
  const pattern = useMemo(() => searchPattern(wanted), [wanted]);
  const [onlyMatches, setOnlyMatches] = useState(false);
  const [wrap, setWrap] = useState(
    () => localStorage.getItem(wrapKey) !== "off",
  );
  const [currentKey, setCurrentKey] = useState<number>();

  const { pieces, matches, count, longest } = useFiltered(log.chunks, {
    service,
    pattern,
    onlyMatches,
  });
  const { scroller, content, onScroll, reveal } = useFollowing(stream);
  // Only a guess for lines that nobody has seen yet, so it needn't follow the width of the panel.
  const [columns] = useState(() => Math.floor(Math.min(innerWidth, 640) / 7.5));

  // The newest match is the most interesting one, so a new search starts there. New lines that match
  // don't move the person.
  const [searched, setSearched] = useState(pattern);
  if (pattern !== searched) {
    setSearched(pattern);
    setCurrentKey(pattern && !onlyMatches ? matches.at(-1) : undefined);
  }
  useEffect(() => {
    if (currentKey === undefined) return;
    stream.hold();
    reveal(currentKey);
  }, [stream, reveal, currentKey, onlyMatches]);

  const place = currentKey === undefined ? -1 : matches.indexOf(currentKey);
  function step(by: 1 | -1) {
    // The current match may be gone, because old lines are dropped.
    const from = place === -1 && by === -1 ? matches.length : place;
    const next = matches[(from + by + matches.length) % matches.length]!;
    setCurrentKey(next);
    // With a single match, the person may have scrolled away from it.
    if (next === currentKey) reveal(next);
  }

  const services = app.services.map(({ name }) => name);
  // The app is a new object after every change, but lines only have to be drawn again for new names.
  const labelList = JSON.stringify(
    services.map((name) => [name, serviceLabel(app, name)]),
  );
  const labels = useMemo(
    () => new Map(JSON.parse(labelList) as [string, string][]),
    [labelList],
  );
  const showsService = services.length > 1 && !service;
  const metaWidth =
    10 +
    (showsService
      ? Math.min(
          Math.max(...[...labels.values()].map((name) => name.length)),
          14,
        ) + 1
      : 0);
  const isFiltered = service !== "" || (onlyMatches && pattern !== undefined);

  function asText(): string {
    return pieces
      .flatMap(({ lines }) => lines)
      .map(({ at, service: from, text }) =>
        [at, services.length > 1 && from, text].filter(Boolean).join("  "),
      )
      .join("\n");
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(asText());
      toast.add({
        type: "success",
        title: `${formatCount(count)} ${count === 1 ? "line" : "lines"} copied`,
      });
    } catch {
      toast.add({
        type: "error",
        title: "Couldn't copy the lines. Download them instead.",
      });
    }
  }

  function download() {
    const url = URL.createObjectURL(
      new Blob([`${asText()}\n`], { type: "text/plain" }),
    );
    const link = document.createElement("a");
    link.href = url;
    const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-");
    link.download = `${app.id.replaceAll("/", "-")}-${stamp}.log`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }

  return (
    <>
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b px-4 pb-3">
        <InputGroup className="w-auto min-w-0 grow basis-40 pointer-coarse:h-10">
          <InputGroupInput
            aria-label="Search the logs"
            placeholder="Search"
            enterKeyHint="search"
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && matches.length > 0) {
                event.preventDefault();
                step(event.shiftKey ? 1 : -1);
              }
              if (event.key === "Escape" && search) {
                // Or it would close the panel.
                event.preventDefault();
                event.stopPropagation();
                setSearch("");
              }
            }}
          />
          <InputGroupAddon>
            <SearchIcon aria-hidden />
          </InputGroupAddon>
          {search && (
            <InputGroupAddon align="inline-end">
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label="Clear the search"
                onClick={() => setSearch("")}
              >
                <XIcon />
              </Button>
            </InputGroupAddon>
          )}
        </InputGroup>
        {services.length > 1 && (
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  variant="outline"
                  aria-label={`Service: ${service ? labels.get(service) : "all"}`}
                />
              }
            >
              <span className="max-w-32 truncate">
                {service ? labels.get(service) : "All services"}
              </span>
              <ChevronDownIcon className="text-muted-foreground" />
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="end"
              className="w-auto max-w-72 min-w-44"
            >
              <DropdownMenuRadioGroup
                value={service}
                onValueChange={setService}
              >
                {["", ...services].map((name) => (
                  <DropdownMenuRadioItem
                    closeOnClick
                    key={name}
                    value={name}
                    className="pointer-coarse:min-h-10"
                  >
                    {name ? labels.get(name) : "All services"}
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                variant="ghost"
                size="icon"
                aria-label="More for the logs"
              />
            }
          >
            <EllipsisVerticalIcon />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-auto min-w-44">
            <DropdownMenuCheckboxItem
              checked={wrap}
              onCheckedChange={(next) => {
                localStorage.setItem(wrapKey, next ? "on" : "off");
                setWrap(next);
              }}
              className="pointer-coarse:min-h-10"
            >
              Wrap long lines
            </DropdownMenuCheckboxItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem disabled={count === 0} onClick={copy}>
              <CopyIcon />
              {isFiltered ? "Copy these lines" : "Copy all lines"}
            </DropdownMenuItem>
            <DropdownMenuItem disabled={count === 0} onClick={download}>
              <DownloadIcon />
              {isFiltered ? "Download these lines" : "Download all lines"}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        {pattern && (
          <div className="flex basis-full items-center gap-1">
            <span role="status" className="mr-auto text-muted-foreground">
              {matches.length === 0
                ? "No matches"
                : place === -1
                  ? `${formatCount(matches.length)} ${matches.length === 1 ? "match" : "matches"}`
                  : `${formatCount(place + 1)} of ${formatCount(matches.length)}`}
            </span>
            <Button
              variant="outline"
              size="sm"
              aria-pressed={onlyMatches}
              onClick={() => setOnlyMatches(!onlyMatches)}
              className="mr-1 aria-pressed:border-primary aria-pressed:bg-accent aria-pressed:text-accent-foreground"
            >
              {onlyMatches && <CheckIcon />}
              Only matches
            </Button>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Older match"
              disabled={matches.length === 0}
              focusableWhenDisabled
              onClick={() => step(-1)}
            >
              <ChevronUpIcon />
            </Button>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Newer match"
              disabled={matches.length === 0}
              focusableWhenDisabled
              onClick={() => step(1)}
            >
              <ChevronDownIcon />
            </Button>
          </div>
        )}
      </div>

      {log.status === "failed" && (
        <div role="alert" className="border-b p-3">
          <ProblemNote
            action={
              <Button variant="outline" size="sm" onClick={stream.connect}>
                Try again
              </Button>
            }
          >
            {log.problem}
          </ProblemNote>
        </div>
      )}
      <div className="relative flex min-h-0 grow flex-col">
        <div
          ref={scroller}
          onScroll={onScroll}
          // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- The keyboard has to scroll.
          tabIndex={0}
          role="region"
          aria-label="Log lines"
          className="min-h-0 grow contain-content overflow-auto overscroll-contain bg-background font-mono text-xs leading-5 outline-none focus-visible:inset-ring-2 focus-visible:inset-ring-ring"
          style={{ overflowAnchor: log.held ? "auto" : "none" }}
        >
          <div
            ref={content}
            data-wrap={wrap || undefined}
            // Room for the button that covers the end.
            data-held={log.held || undefined}
            className="group/log @container min-w-full py-2 data-held:pb-16"
            style={
              {
                "--log-meta": `${metaWidth}ch`,
                // Without this, the width would depend on which lines are in view.
                width: wrap ? undefined : `${longest + metaWidth + 8}ch`,
              } as CSSProperties
            }
          >
            {log.cut && count > 0 && !isFiltered && (
              <p className="px-4 pb-2 font-sans text-muted-foreground">
                {log.count >= mostLines
                  ? `Only the newest ${formatCount(mostLines)} lines stay here.`
                  : "Older lines aren't shown."}
              </p>
            )}
            {pieces.map(({ key, lines, matches: found }, index) => (
              <LogChunk
                key={key}
                lines={lines}
                previousDay={lastDay(pieces[index - 1]?.lines)}
                labels={showsService ? labels : undefined}
                pattern={found.length > 0 ? pattern : undefined}
                currentKey={
                  lines.some((line) => line.key === currentKey)
                    ? currentKey
                    : undefined
                }
                columns={wrap ? columns : undefined}
              />
            ))}
          </div>
          {count === 0 && <Nothing log={log} isFiltered={isFiltered} />}
        </div>
        {log.held && (
          <Button
            onClick={() => {
              setCurrentKey(undefined);
              stream.release();
            }}
            className="absolute bottom-4 left-1/2 -translate-x-1/2 rounded-full shadow-lg"
          >
            <ArrowDownIcon />
            {log.missed > 0 && !isFiltered
              ? `${formatCount(log.missed)} new ${log.missed === 1 ? "line" : "lines"}`
              : "Jump to newest"}
          </Button>
        )}
      </div>

      <div className="flex min-h-10 shrink-0 items-center justify-between gap-3 border-t px-4 py-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] text-muted-foreground">
        <span role="status" className="flex items-center gap-2">
          <Status app={app} log={log} />
        </span>
        <span>
          {formatCount(count)} {count === 1 ? "line" : "lines"}
        </span>
      </div>
    </>
  );
}

function lastDay(lines: readonly Line[] = []): string {
  return lines.findLast(({ day }) => day !== "")?.day ?? "";
}

function Status({ app, log }: { app: App; log: LogState }) {
  switch (log.status) {
    case "opening":
      return "Loading";
    case "live":
      return log.held ? (
        "Paused"
      ) : (
        <>
          <span aria-hidden className="size-2 rounded-full bg-primary" />
          Live
        </>
      );
    case "reconnecting":
      return (
        <>
          <Spinner />
          Not connected. Trying again.
        </>
      );
    case "failed":
      return null;
    default:
      return app.state === "stopped"
        ? `${app.name} is stopped`
        : "The log has ended";
  }
}

function Nothing({ log, isFiltered }: { log: LogState; isFiltered: boolean }) {
  if (log.status === "opening" || log.status === "reconnecting") {
    return (
      <div className="grid place-items-center py-10 text-muted-foreground">
        <Spinner className="size-5" />
      </div>
    );
  }
  if (log.status === "failed") return null;
  return (
    <div className="font-sans text-sm">
      <EmptyState title={isFiltered ? "No lines match" : "No lines yet"} />
    </div>
  );
}
