/** Turns the text of a unified diff into lines that can be shown one by one. */

export type DiffLine = {
  kind: "add" | "remove" | "same" | "gap" | "file";
  text: string;
  /** From where to where the text differs from its other version. */
  differs?: [start: number, end: number];
};

/** With these, a line can look like something else than what gets applied. */
const deceptive =
  /[\u061c\u200b\u200e\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/g;

function spellOut(character: string): string {
  const code = character.charCodeAt(0).toString(16).toUpperCase();
  return `⟨U+${code.padStart(4, "0")}⟩`;
}

export function parseDiff(diff: string): DiffLine[] {
  const readable = diff.replace(/\n$/, "").replace(deceptive, spellOut);
  const lines: DiffLine[] = [];
  let oldName = "";
  // How many lines of the current hunk are still to come. A removed line can start with "--", so
  // only the count tells it from the header of the next file.
  let [oldLeft, newLeft] = [0, 0];
  let sawHunk = false;

  for (const line of readable.split("\n")) {
    const hunk = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
    if (hunk) {
      const [, oldStart, oldCount = "1", newStart, newCount = "1"] = hunk;
      oldLeft = Number(oldCount);
      newLeft = Number(newCount);
      const isFirst = lines.length === 0 || lines.at(-1)?.kind === "file";
      const startsAtTop = Number(oldStart) <= 1 && Number(newStart) <= 1;
      if (!isFirst || !startsAtTop) lines.push({ kind: "gap", text: "" });
      sawHunk = true;
      continue;
    }
    if (sawHunk && oldLeft <= 0 && newLeft <= 0) {
      if (line.startsWith("\\")) continue;
      sawHunk = false;
    }
    if (!sawHunk) {
      const name = line.match(/^(?:---|\+\+\+) (?:[ab]\/)?([^\t]*)/)?.[1] ?? "";
      if (line.startsWith("--- ")) oldName = name;
      if (line.startsWith("+++ ")) {
        lines.push({
          kind: "file",
          text: name === "/dev/null" ? oldName : name,
        });
      }
      continue;
    }
    if (line.startsWith("\\")) continue;
    const text = line.slice(1);
    if (line.startsWith("+")) {
      newLeft--;
      lines.push({ kind: "add", text });
    } else if (line.startsWith("-")) {
      oldLeft--;
      lines.push({ kind: "remove", text });
    } else {
      oldLeft--;
      newLeft--;
      lines.push({ kind: "same", text });
    }
  }
  markDifferences(lines);
  return lines;
}

/** One row of two columns. A line that only one side has leaves the other one empty. */
export type DiffRow = { before?: DiffLine; after?: DiffLine } | DiffLine;

/** Puts what was removed next to what took its place. Files and gaps stay as they are. */
export function inColumns(lines: DiffLine[]): DiffRow[] {
  const rows: DiffRow[] = [];
  for (let i = 0; i < lines.length;) {
    const line = lines[i]!;
    const removed = countFrom(lines, i, "remove");
    const added = countFrom(lines, i + removed, "add");
    for (let row = 0; row < Math.max(removed, added); row++) {
      rows.push({
        before: row < removed ? lines[i + row] : undefined,
        after: row < added ? lines[i + removed + row] : undefined,
      });
    }
    if (removed + added === 0) {
      rows.push(line.kind === "same" ? { before: line, after: line } : line);
    }
    i += Math.max(removed + added, 1);
  }
  return rows;
}

/** Finds the lines that were edited and not replaced, and which part of them is different. */
function markDifferences(lines: DiffLine[]) {
  for (let i = 0; i < lines.length;) {
    const removed = countFrom(lines, i, "remove");
    const added = countFrom(lines, i + removed, "add");
    for (let pair = 0; pair < Math.min(removed, added); pair++) {
      compare(lines[i + pair]!, lines[i + removed + pair]!);
    }
    i += Math.max(removed + added, 1);
  }
}

function countFrom(lines: DiffLine[], from: number, kind: DiffLine["kind"]) {
  let count = 0;
  while (lines[from + count]?.kind === kind) count++;
  return count;
}

function compare(before: DiffLine, after: DiffLine) {
  const [a, b] = [before.text, after.text];
  const shorter = Math.min(a.length, b.length);
  let start = 0;
  while (start < shorter && a[start] === b[start]) start++;
  // An emoji is two characters, and half of one can't be shown.
  if (isSecondHalf(a[start]) || isSecondHalf(b[start])) start--;
  let end = 0;
  while (end < shorter - start && a.at(-1 - end) === b.at(-1 - end)) end++;
  if (end > 0 && isSecondHalf(a.at(-end))) end--;

  // Lines that share only their indentation and a letter or two are different lines.
  const indent = a.length - a.trimStart().length;
  const shared = start - Math.min(indent, start) + end;
  if (shared * 2 < Math.max(a.trim().length, b.trim().length)) return;
  before.differs = [start, a.length - end];
  after.differs = [start, b.length - end];
}

const isSecondHalf = (character = "") => /[\udc00-\udfff]/.test(character);

/** Shortens a diff to its first lines, and very long lines to their start. */
export function fold(
  lines: DiffLine[],
): { lines: DiffLine[]; hidden: number } | undefined {
  const isLong = lines.length > mostLines + fewLines;
  if (!isLong && lines.every(({ text }) => text.length <= mostLetters)) {
    return undefined;
  }
  const kept = isLong ? lines.slice(0, mostLines) : lines;
  return {
    lines: kept.map((line) =>
      line.text.length > mostLetters
        ? {
            ...line,
            text: `${line.text.slice(0, mostLetters)}…`,
            differs: undefined,
          }
        : line,
    ),
    hidden: lines.length - kept.length,
  };
}

const mostLines = 24;
/** Nobody wants to press a button to see three more lines. */
const fewLines = 8;
const mostLetters = 400;
