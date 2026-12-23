/** What a line in a terminal holds at least. */
const usualWidth = 80;

/**
 * Lines up columns. When a line is too short for them, the widest are cut. With `keepsFirst`, the first
 * one stays whole, because it holds what somebody has to type.
 */
export function table(
  rows: string[][],
  {
    width = usualWidth,
    keepsFirst = false,
  }: { width?: number; keepsFirst?: boolean } = {},
): string {
  const count = Math.max(0, ...rows.map((row) => row.length));
  const widths = Array.from({ length: count }, (_, column) =>
    Math.max(...rows.map((row) => Bun.stringWidth(row[column] ?? ""))),
  );
  const gaps = 2 * (count - 1);
  const start = keepsFirst ? 1 : 0;
  while (sum(widths) + gaps > width && widths.length > start) {
    const widest = widths.indexOf(Math.max(...widths.slice(start)), start);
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
  return `${Number(value.toFixed(value < 10 ? 1 : 0))} ${units[0]}`;
}
