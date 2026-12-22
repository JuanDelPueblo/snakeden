import { type RefCallback, useMemo } from "react";

/** The whole file as text. Long lines scroll sideways, because their start decides what they mean. */
export function WholeFile({
  label,
  text,
  onChange,
  field,
  describedBy,
  isWrong = false,
}: {
  label: string;
  /** The id of what says more about it, such as a mistake. */
  describedBy?: string;
  isWrong?: boolean;
  text: string;
  onChange: (text: string) => void;
  /** To jump to a line of it. */
  field: RefCallback<HTMLTextAreaElement>;
}) {
  const count = useMemo(() => text.split("\n").length, [text]);
  return (
    <div className="flex overflow-hidden rounded-xl border bg-background font-mono text-base/6 focus-within:border-ring focus-within:ring-3 focus-within:ring-ring/50 md:text-xs/5">
      <div
        aria-hidden
        className="shrink-0 border-r bg-muted/60 px-2 py-2 text-right whitespace-pre text-muted-foreground select-none max-sm:hidden"
      >
        {Array.from({ length: count }, (_, i) => i + 1).join("\n")}
      </div>
      <textarea
        ref={field}
        aria-label={label}
        aria-describedby={describedBy}
        aria-invalid={isWrong || undefined}
        wrap="off"
        rows={count + 1}
        autoComplete="off"
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        value={text}
        onChange={(event) => onChange(event.target.value)}
        className="min-w-0 grow resize-none overflow-x-auto overflow-y-hidden bg-transparent px-3 py-2 whitespace-pre outline-none"
      />
    </div>
  );
}

/** Puts the cursor on a line and brings it into view. */
export function goToLine(field: HTMLTextAreaElement, line: number) {
  const lines = field.value.split("\n");
  const start = lines.slice(0, line - 1).join("\n").length + (line > 1 ? 1 : 0);
  field.focus({ preventScroll: true });
  field.setSelectionRange(start, start + (lines[line - 1] ?? "").length);
  const { top } = field.getBoundingClientRect();
  const height = parseFloat(getComputedStyle(field).lineHeight);
  scrollTo({ top: scrollY + top + line * height - innerHeight / 3 });
}
