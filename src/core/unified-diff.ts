const context = 3;

/** Compares two texts by line and returns the hunks of a unified diff, without file names. */
export function unifiedDiff(before: string, after: string): string {
  const lines = compare(splitLines(before), splitLines(after));
  const near = lines.map(() => false);
  for (const [i, { mark }] of lines.entries()) {
    if (mark === " ") continue;
    near.fill(true, Math.max(0, i - context), i + context + 1);
  }

  const hunks: string[] = [];
  let [oldLine, newLine] = [1, 1];
  for (let i = 0; i < lines.length;) {
    if (!near[i]) {
      oldLine++;
      newLine++;
      i++;
      continue;
    }
    const start = i;
    while (near[i]) i++;
    const hunk = lines.slice(start, i);
    const oldCount = hunk.filter(({ mark }) => mark !== "+").length;
    const newCount = hunk.filter(({ mark }) => mark !== "-").length;
    // By convention a side without lines starts at the line before it.
    const oldStart = oldCount ? oldLine : oldLine - 1;
    const newStart = newCount ? newLine : newLine - 1;
    hunks.push(
      `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`,
      ...hunk.map(({ mark, text }) => mark + text),
    );
    oldLine += oldCount;
    newLine += newCount;
  }
  return hunks.join("\n");
}

type Line = { mark: " " | "-" | "+"; text: string };

function splitLines(text: string): string[] {
  const trimmed = text.replace(/\n$/, "");
  return trimmed === "" ? [] : trimmed.split("\n");
}

/** While someone types, only a few lines in the middle of a file differ. */
function compare(a: string[], b: string[]): Line[] {
  const shorter = Math.min(a.length, b.length);
  let start = 0;
  while (start < shorter && a[start] === b[start]) start++;
  let end = 0;
  while (end < shorter - start && a.at(-1 - end) === b.at(-1 - end)) end++;
  const same = (text: string): Line => ({ mark: " ", text });
  return [
    ...a.slice(0, start).map(same),
    ...compareAll(
      a.slice(start, a.length - end),
      b.slice(start, b.length - end),
    ),
    ...a.slice(a.length - end).map(same),
  ];
}

/** The longest common subsequence of lines. Config entries are short, so a full table is fine. */
function compareAll(a: string[], b: string[]): Line[] {
  const width = b.length + 1;
  const length = new Uint32Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      length[i * width + j] =
        a[i] === b[j]
          ? length[(i + 1) * width + j + 1]! + 1
          : Math.max(length[(i + 1) * width + j]!, length[i * width + j + 1]!);
    }
  }

  const lines: Line[] = [];
  let [i, j] = [0, 0];
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      lines.push({ mark: " ", text: a[i]! });
      i++;
      j++;
    } else if (
      i < a.length &&
      (j === b.length ||
        length[(i + 1) * width + j]! >= length[i * width + j + 1]!)
    ) {
      lines.push({ mark: "-", text: a[i++]! });
    } else {
      lines.push({ mark: "+", text: b[j++]! });
    }
  }
  return lines;
}
