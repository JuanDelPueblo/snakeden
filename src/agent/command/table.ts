/** What a line in a terminal holds at least. */
const width = 80;

/** Lines up columns. The last one gets the rest of the line, and others are cut when it's too short. */
export function table(rows: string[][]): string {
  const count = Math.max(0, ...rows.map((row) => row.length));
  const widths = Array.from({ length: count }, (_, column) =>
    Math.max(...rows.map((row) => Bun.stringWidth(row[column] ?? ""))),
  );
  const gaps = 2 * (count - 1);
  while (sum(widths) + gaps > width) {
    const widest = widths.indexOf(Math.max(...widths));
    if (widths[widest]! <= 8) break;
    widths[widest]!--;
  }
  return rows
    .map((row) =>
      row
        .map((text, column) => {
          const cell = fit(text, widths[column]!);
          const space = " ".repeat(widths[column]! - Bun.stringWidth(cell));
          return cell + space;
        })
        .join("  ")
        .trimEnd(),
    )
    .join("\n");
}

const sum = (numbers: number[]) => numbers.reduce((all, one) => all + one, 0);

function fit(text: string, longest: number): string {
  if (Bun.stringWidth(text) <= longest) return text;
  let short = text;
  while (Bun.stringWidth(short) > longest - 1) short = short.slice(0, -1);
  return `${short}…`;
}

/** For example "3 hours ago" or "in 5 minutes". */
export function timeWords(date: string, now = Date.now()): string {
  const seconds = (Date.parse(date) - now) / 1000;
  const units = [
    ["day", 86_400],
    ["hour", 3600],
    ["minute", 60],
  ] as const;
  const format = new Intl.RelativeTimeFormat("en", { numeric: "always" });
  for (const [unit, length] of units) {
    if (Math.abs(seconds) >= length) {
      return format.format(Math.trunc(seconds / length), unit);
    }
  }
  return "just now";
}

export function sizeWords(bytes: number): string {
  const units = ["B", "kB", "MB", "GB", "TB"];
  let value = bytes;
  while (value >= 999.5 && units.length > 1) {
    value /= 1000;
    units.shift();
  }
  return `${value < 10 && value % 1 ? value.toFixed(1) : Math.round(value)} ${units[0]}`;
}
