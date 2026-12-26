import { type Data, isData } from "./data.ts";

/** What a key can get here. `undefined` takes it out of the file. */
export type Value = string | number | boolean | string[];
export type Values = Record<string, Value | undefined>;

/** One `[[key]]` of a file, found by one of its values, such as the VM with the name "dev". */
export type Place<Value = string | string[]> = {
  key: string;
  by: Record<string, Value>;
};

/**
 * Changes a file of TOML the way a careful person does: only the lines that have to change. Comments, the
 * order and the spelling of everything else stay. Each function answers undefined when the file is written
 * in a way that it doesn't understand, and then nobody may write anything. Whatever it answers was read
 * again, and says exactly what it should.
 */
export function addTable(
  text: string,
  key: string,
  values: Values,
): string | undefined {
  const file = scan(text);
  if (!file) return undefined;
  const lines = [`[[${key}]]`, ...linesOf(values)];
  const last = file.tables.findLast((one) => one.key === key);
  const wanted = (data: Data) => {
    const before = valueAt(data, key);
    if (before !== undefined && !Array.isArray(before)) return undefined;
    return insertAt(data, key, [...(before ?? []), without(values)]);
  };
  // Next to its like, else at the end. A table at the end can't become a part of another one.
  const at = last ? endOf(file, last) : lastLine(file.lines) + 1;
  const before = file.lines.slice(0, at);
  const after = file.lines.slice(at);
  const next = [
    ...before,
    ...(before.length > 0 ? [""] : []),
    ...lines,
    ...(after.some((line) => line.trim()) ? after : []),
  ];
  return checked(text, file.join(next), wanted);
}

export function changeTable(
  text: string,
  place: Place,
  values: Values,
): string | undefined {
  const file = scan(text);
  const table = file && find(text, file, place);
  if (!file || !table) return undefined;
  const lines = [...file.lines];
  /** Where a new key goes: below the last one. */
  let end = table.at;
  for (const { to } of table.keys) end = Math.max(end, to);
  const added: string[] = [];
  const changes: { from: number; to: number; lines: string[] }[] = [];
  const now = tablesAt(parse(text)!, place.key)[table.index]!;
  for (const [key, value] of Object.entries(values)) {
    if (Bun.deepEquals(now[key], value)) continue;
    const known = table.keys.find((one) => one.key === key);
    if (!known) {
      // It's there, but written in a way that this doesn't know.
      if (now[key] !== undefined) return undefined;
      added.push(...linesOf({ [key]: value }));
      continue;
    }
    if (value === undefined) {
      changes.push({ ...known, lines: [] });
      continue;
    }
    const before = now[key];
    const rows =
      Array.isArray(before) && Array.isArray(value)
        ? changedRows(
            lines.slice(known.from, known.to + 1),
            before as string[],
            value,
          )
        : undefined;
    if (rows) {
      changes.push({ ...known, lines: rows });
      continue;
    }
    const first = lines[known.from]!;
    const comment = lines[known.to]!.slice(known.valueEnd);
    const start = first.slice(0, known.valueStart);
    changes.push({ ...known, lines: [`${start}${spell(value)}${comment}`] });
  }
  if (added.length > 0) {
    changes.push({ from: end + 1, to: end, lines: added });
  }
  for (const one of changes.toSorted((a, b) => b.from - a.from)) {
    lines.splice(one.from, one.to - one.from + 1, ...one.lines);
  }
  return checked(text, file.join(lines), (data) =>
    replaced(data, place.key, table.index, (before) => [
      without({ ...before, ...values } as Values),
    ]),
  );
}

/**
 * A list with a line for each entry: only the lines of those that come or go change, so the comments behind
 * the others stay. Undefined when it's written in another way, or when others change their places.
 */
function changedRows(
  rows: string[],
  before: string[],
  next: string[],
): string[] | undefined {
  const kept = before.filter((one) => next.includes(one));
  const added = next.slice(kept.length);
  const isPlain =
    rows.length > 2 &&
    /\[\s*(#.*)?$/.test(rows[0]!) &&
    /^\s*\]/.test(rows.at(-1)!) &&
    Bun.deepEquals(next.slice(0, kept.length), kept);
  if (!isPlain) return undefined;
  const row = /^(\s*)("(?:[^"\\]|\\.)*"|'[^']*')(\s*)(,?)(\s*(?:#.*)?)$/;
  let index = 0;
  let last = -1;
  let indent = "  ";
  const result = [rows[0]!];
  for (const line of rows.slice(1, -1)) {
    const parts = row.exec(line);
    if (!parts) {
      // A comment about those below it, or two in one line.
      if (line.trim() && !isComment(line)) return undefined;
      result.push(line);
      continue;
    }
    indent = parts[1]!;
    if (!next.includes(before[index++]!)) continue;
    last = result.length;
    result.push(line);
  }
  if (index !== before.length) return undefined;
  if (added.length > 0) {
    if (last >= 0) {
      result[last] = result[last]!.replace(
        row,
        (line, indent, text, gap, comma, rest) =>
          comma ? line : `${indent}${text},${gap}${rest}`,
      );
    }
    const lines = added.map((one) => `${indent}${quote(one)},`);
    result.splice(last >= 0 ? last + 1 : result.length, 0, ...lines);
  }
  return [...result, rows.at(-1)!];
}

export function removeTable(text: string, place: Place): string | undefined {
  const file = scan(text);
  const table = file && find(text, file, place);
  if (!file || !table) return undefined;
  const { lines } = file;
  let from = table.at;
  // What stands directly above it is about it. But above the first of several, it may be about all of them.
  const isFirstOfMore =
    table.index === 0 &&
    file.tables.filter((one) => one.key === table.key).length > 1;
  if (!isFirstOfMore) {
    while (from > 0 && isComment(lines[from - 1]!)) from--;
  }
  let to = endOf(file, table);
  while (to < lines.length && !lines[to]!.trim()) to++;
  const isLast = to === lines.length;
  while (isLast && from > 0 && !lines[from - 1]!.trim()) from--;
  const next = [...lines.slice(0, from), ...lines.slice(to)];
  const after = file.join(next);
  const afterFile = scan(after);
  const keepEmpty = (path: string) =>
    afterFile?.tables.some(
      (one) => one.key === path || one.key.startsWith(`${path}.`),
    ) ?? false;
  return checked(text, after, (data) =>
    replaced(data, place.key, table.index, () => [], keepEmpty),
  );
}

/** Puts one more text into a list at the top of the file, such as `pools`. */
export function addToList(
  text: string,
  key: string,
  value: string,
): string | undefined {
  const file = scan(text);
  const data = parse(text);
  if (!file || !data) return undefined;
  const before = data[key] ?? [];
  if (!Array.isArray(before)) return undefined;
  if (before.includes(value)) return text;
  const wanted = (data: Data) => ({ ...data, [key]: [...before, value] });
  const known = file.keys.find((one) => one.key === key);
  if (!known) {
    const line = `${key} = ${spell([value])}`;
    const rest = file.lines.some((one) => one.trim()) ? file.lines : [];
    // Before the first table, because everything after that belongs to one.
    const at = file.keys.at(-1)?.to ?? -1;
    const next =
      at < 0
        ? [line, ...(rest.length > 0 && rest[0]!.trim() ? [""] : []), ...rest]
        : [...rest.slice(0, at + 1), line, ...rest.slice(at + 1)];
    return checked(text, file.join(next), wanted);
  }
  const lines = [...file.lines];
  const last = lines[known.to]!;
  const inside = last.slice(0, known.valueEnd - 1);
  const isEmpty = before.length === 0;
  const isAlone = known.from !== known.to && !inside.trim();
  if (isAlone) {
    // The list has a line for each entry, and may end with a comma or not.
    const above = lines[known.to - 1]!;
    const hasComma = /,\s*(#.*)?$/.test(above);
    if (!hasComma && above.includes("#")) return undefined;
    if (!hasComma && !isEmpty) lines[known.to - 1] = `${above.trimEnd()},`;
    const indent = /^\s*/.exec(above)![0] || "  ";
    lines.splice(known.to, 0, `${indent}${JSON.stringify(value)},`);
  } else {
    const start = inside.trimEnd().replace(/,$/, "");
    lines[known.to] =
      `${start}${isEmpty ? "" : ", "}${JSON.stringify(value)}]${last.slice(known.valueEnd)}`;
  }
  return checked(text, file.join(lines), wanted);
}

/** Nothing is written that wouldn't be read back as exactly what was wanted. */
function checked(
  before: string,
  after: string,
  wanted: (data: Data) => Data | undefined,
): string | undefined {
  const [old, now] = [parse(before), parse(after)];
  const expected = old && wanted(old);
  return now && expected && Bun.deepEquals(now, expected) ? after : undefined;
}

function parse(text: string): Data | undefined {
  try {
    return Bun.TOML.parse(text) as Data;
  } catch {
    return undefined;
  }
}

const without = (values: Values) =>
  Object.fromEntries(
    Object.entries(values).filter(([, value]) => value !== undefined),
  );
/** A key with dots names a table inside others, such as `backup.folder`. */
const pathOf = (key: string) => key.split(".");
const valueAt = (data: Data, key: string): unknown => {
  let value: unknown = data;
  for (const part of pathOf(key)) {
    if (!isData(value)) return undefined;
    value = value[part];
  }
  return value;
};
const tablesAt = (data: Data, key: string): Data[] => {
  const list = valueAt(data, key);
  return Array.isArray(list) && list.every(isData) ? list : [];
};
const insertAt = (
  data: Data,
  key: string,
  value: unknown,
): Data | undefined => {
  const [part, ...rest] = pathOf(key);
  if (part === undefined) return undefined;
  if (rest.length === 0) return { ...data, [part]: value };
  const child = data[part];
  if (child !== undefined && !isData(child)) return undefined;
  const next = insertAt(isData(child) ? child : {}, rest.join("."), value);
  return next && { ...data, [part]: next };
};
function replaced(
  data: Data,
  key: string,
  index: number,
  change: (table: Data) => Data[],
  keepEmpty: (path: string) => boolean = () => false,
): Data {
  const path = pathOf(key);
  const update = (data: Data, depth: number): Data | undefined => {
    const part = path[depth]!;
    const rest = { ...data };
    if (depth === path.length - 1) {
      const before = tablesAt(data, part);
      const tables = before.flatMap((one, i) =>
        i === index ? change(one) : [one],
      );
      if (tables.length > 0) {
        rest[part] = tables;
        return rest;
      }
      delete rest[part];
    } else {
      const child = data[part];
      if (!isData(child)) return rest;
      const next = update(child, depth + 1);
      if (next === undefined) delete rest[part];
      else rest[part] = next;
    }
    if (
      depth > 0 &&
      Object.keys(rest).length === 0 &&
      !keepEmpty(path.slice(0, depth).join("."))
    ) {
      return undefined;
    }
    return rest;
  };
  return update(data, 0) ?? {};
}

// A text of JSON is one of TOML too, except for one character.
const quote = (text: string) =>
  JSON.stringify(text).replaceAll("\u007f", "\\u007f");
const spell = (value: Value): string =>
  Array.isArray(value)
    ? `[${value.map(quote).join(", ")}]`
    : typeof value === "string"
      ? quote(value)
      : String(value);
const linesOf = (values: Values) =>
  Object.entries(values).flatMap(([key, value]) =>
    value === undefined ? [] : [`${key} = ${spell(value)}`],
  );

const isComment = (line: string) => /^\s*#/.test(line);
const lastLine = (lines: string[]) =>
  lines.findLastIndex((line) => line.trim());

// Reading where everything is

type Key = {
  key: string;
  /** The lines from the key to the end of its value. */
  from: number;
  to: number;
  /** In the first and in the last of these lines. */
  valueStart: number;
  valueEnd: number;
};
type Header = {
  key: string;
  /** Only `[[key]]`. Of these, it's the one with this number. */
  index: number;
  isList: boolean;
  /** The line of the header. */
  at: number;
  keys: Key[];
};
type Scanned = {
  lines: string[];
  /** Those before the first header. */
  keys: Key[];
  tables: Header[];
  join: (lines: string[]) => string;
};

/** Quotes are for names with a dot, such as "push.json". */
const keyStart = /^\s*(?:([\w-]+)|"([^"\\]*)"|'([^']*)')\s*=\s*/;
const header =
  /^\s*(\[\[|\[)\s*([\w-]+(?:\s*\.\s*[\w-]+)*)\s*(\]\]|\])\s*(#.*)?$/;

/**
 * Finds the line of a key, or of the table when it isn't there. The path is empty for the top of the file.
 * Of several tables with the same path, `index` is the number.
 */
export function tomlLines(
  text: string,
): (
  table: { path: string; index: number },
  key?: string,
) => number | undefined {
  const file = scan(text);
  return ({ path, index }, key) => {
    if (!file) return undefined;
    const table = file.tables.find(
      (one) => one.key === path && one.index === index,
    );
    const keys = path === "" ? file.keys : table?.keys;
    const own = keys?.find((one) => one.key === key);
    // A table that nobody knows is a key of the one around it.
    const below = file.tables.find(
      (one) => one.key === (path === "" ? key : `${path}.${key}`),
    );
    const at = own?.from ?? below?.at ?? table?.at;
    return at === undefined ? undefined : at + 1;
  };
}

/** Undefined for a file with something in it that isn't plain, such as a key with a dot. */
function scan(text: string): Scanned | undefined {
  const newLine = text.includes("\r\n") ? "\r\n" : "\n";
  // Two kinds in one file would mean to change lines that nobody has asked for.
  if (newLine === "\r\n" && /(^|[^\r])\n/.test(text)) return undefined;
  const lines = text.split(newLine);
  if (lines.at(-1) === "") lines.pop();
  const keys: Key[] = [];
  const tables: Header[] = [];
  const counts = new Map<string, number>();
  for (let at = 0; at < lines.length; at++) {
    const line = lines[at]!;
    if (!line.trim() || isComment(line)) continue;
    const [, open, name] = header.exec(line) ?? [];
    if (open && name) {
      const key = name.replace(/\s/g, "");
      const isList = open === "[[";
      const index = isList ? (counts.get(key) ?? 0) : 0;
      if (isList) counts.set(key, index + 1);
      tables.push({ key, index, isList, at, keys: [] });
      continue;
    }
    const found = keyStart.exec(line);
    if (!found) return undefined;
    const end = endOfValue(lines, at, found[0].length);
    if (!end) return undefined;
    (tables.at(-1)?.keys ?? keys).push({
      key: found[1] ?? found[2] ?? found[3]!,
      ...{ from: at, to: end.line, valueStart: found[0].length },
      valueEnd: end.column,
    });
    at = end.line;
  }
  const join = (next: string[]) =>
    next.length > 0 ? next.join(newLine) + newLine : "";
  return { lines, keys, tables, join };
}

/** Follows a value over texts, lists and lines, and finds the first character after it. */
function endOfValue(
  lines: string[],
  line: number,
  column: number,
): { line: number; column: number } | undefined {
  let depth = 0;
  for (;;) {
    const text = lines[line]!;
    while (column < text.length) {
      const rest = text.slice(column);
      const long = /^("""|''')/.exec(rest)?.[0];
      if (long) {
        // Nothing here ever needs one, and its end is easy to get wrong.
        return undefined;
      }
      const words = /^("(?:[^"\\]|\\.)*"|'[^']*')/.exec(rest)?.[0];
      if (words) column += words.length;
      else if (/^["']/.test(rest)) return undefined;
      else if (/^[[{]/.test(rest)) {
        depth++;
        column++;
      } else if (/^[\]}]/.test(rest)) {
        depth--;
        column++;
      } else if (rest.startsWith("#")) break;
      else if (depth > 0) column++;
      else {
        const word = /^[^\s#,\]}]+/.exec(rest)?.[0];
        if (!word) return undefined;
        column += word.length;
      }
      if (depth === 0) {
        return /^\s*(#.*)?$/.test(text.slice(column))
          ? { line, column }
          : undefined;
      }
    }
    if (depth === 0 || ++line >= lines.length) return undefined;
    column = 0;
  }
}

/** The line after everything that belongs to a table, with the tables inside of it. */
function endOf({ lines, tables }: Scanned, table: Header): number {
  const own = tables.filter(
    (one, i) =>
      one === table ||
      (i > tables.indexOf(table) &&
        tables
          .slice(tables.indexOf(table) + 1, i + 1)
          .every(({ key }) => key.startsWith(`${table.key}.`))),
  );
  const last = own.at(-1)!;
  const end = last.keys.at(-1)?.to ?? last.at;
  // Comments that follow without a gap can be about its last key, unless the next table has them.
  let after = end + 1;
  while (after < lines.length && isComment(lines[after]!)) after++;
  const next = tables[tables.indexOf(last) + 1];
  return next && after === next.at ? end + 1 : after;
}

function find(
  text: string,
  file: Scanned,
  { key, by }: Place,
): Header | undefined {
  const data = parse(text);
  if (!data) return undefined;
  const all = tablesAt(data, key);
  const matches = all.flatMap((one, index) =>
    Object.entries(by).every(([name, value]) =>
      Bun.deepEquals(one[name], value),
    )
      ? [index]
      : [],
  );
  const headers = file.tables.filter((one) => one.key === key && one.isList);
  // Some of them can be written in one line, and then the numbers don't fit.
  if (matches.length !== 1 || headers.length !== all.length) return undefined;
  return headers[matches[0]!];
}
