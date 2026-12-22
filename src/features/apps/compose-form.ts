import {
  isAlias,
  isCollection,
  isMap,
  isScalar,
  isSeq,
  type Node,
  type Pair,
  parseDocument,
  Scalar,
  type YAMLMap,
  type YAMLSeq,
} from "yaml";

/**
 * Turns the parts of a Compose file that people change into rows of a form, and writes changed rows
 * back. It replaces only the characters of what changed, because writing the whole file anew would
 * lose spaces, quotes and line breaks. Whatever it doesn't fully understand stays closed.
 */

/** Environment values, volumes and ports. */
export type Kind = "settings" | "folders" | "addresses";
export const kinds: Kind[] = ["settings", "folders", "addresses"];

export type Row = {
  /** Stays the same while the form is open. */
  id: string;
  /** The name of a setting, or the side of the machine. */
  left: string;
  /** The value of a setting, or the side of the app. */
  right: string;
  /** The value isn't in the file. This is the name that it goes by where it is kept. */
  keptAs?: string;
  /** It can be seen, but only changed in the file itself. */
  isFixed?: true;
  isReadOnly?: true;
};

export type Section = {
  rows: Row[];
  /** It can't be shown as rows. */
  isClosed: boolean;
};

export type Part = {
  /** The name of the service. */
  name: string;
  sections: Record<Kind, Section>;
  /** It takes settings from files that aren't Compose files. */
  hasOtherFiles: boolean;
};

export type Rows = Record<string, Record<Kind, Row[]>>;

export type ComposeForm = {
  parts: Part[];
  /** The text with these rows, or undefined when that can't be done safely. */
  write: (rows: Rows) => string | undefined;
};

type Splice = { from: number; to: number; text: string };
type Item = {
  row: Row;
  /** From the start of the item to its end, without what surrounds it. */
  range: [number, number];
  write: (row: Row) => Splice[];
};
type Quotes = "'" | '"' | "";
type OpenSection = Section & {
  items: Item[];
  key?: string;
  /** The name and the whole content of the section, when the file has it. */
  range?: [number, number];
  isFlow: boolean;
  isList: boolean;
  /** Where its entries start in their lines. */
  indent: number;
  /** How the last entry is quoted, which new ones follow. */
  quotes: Quotes;
};
type OpenPart = Part & {
  open: Record<Kind, OpenSection>;
  /** Where another section can be added, and how far it is indented. */
  end: number;
  indent: number;
  step: number;
};

const keys: Record<Kind, string> = {
  settings: "environment",
  folders: "volumes",
  addresses: "ports",
};

/** `merge` is what Compose does with "<<". Without it the check of the result would miss some. */
const parse = (text: string) => parseDocument(text, { merge: true });

/** Undefined when the file has no parts that can be read. */
export function readForm(file: string): ComposeForm | undefined {
  // With a line break at the end, the last line is like all others. It goes away again after writing.
  const hasEnd = file.endsWith("\n");
  const text = hasEnd ? file : file + lineBreakOf(file);
  const document = parse(text);
  if (document.errors.length > 0 || !isMap(document.contents)) return undefined;
  if (!canResolve(document)) return undefined;
  const services = document.contents.get("services", true);
  if (!isMap(services) || isShared(services)) return undefined;

  const parts: OpenPart[] = [];
  for (const { key, value } of services.items) {
    if (!isScalar(key) || typeof key.value !== "string") return undefined;
    parts.push(readPart(text, key, value as Node | null));
  }
  return {
    parts: parts.map(({ name, sections, hasOtherFiles }) => ({
      name,
      sections,
      hasOtherFiles,
    })),
    write(rows) {
      const splices = parts.flatMap((part) => writePart(text, part, rows));
      const written = apply(text, splices);
      const result = hasEnd ? written : written.replace(/\r?\n$/, "");
      return isAsWanted(file, result, rows) ? result : undefined;
    },
  };
}

/** An alias can lack its anchor, or stand for more than the parser is willing to repeat. */
function canResolve(document: ReturnType<typeof parse>): boolean {
  try {
    document.toJS();
    return true;
  } catch {
    return false;
  }
}

function readPart(text: string, key: Scalar, value: Node | null): OpenPart {
  const name = String(key.value);
  const isOpen =
    isMap(value) && !value.flow && !isShared(value) && value.items.length > 0;
  const has = (one: string) => isMap(value) && value.has(one);
  // Values from there would be missing in the form, and a new section would hide all of them.
  const borrows = isMap(value) && (borrowsFrom(value) || has("extends"));
  const open = Object.fromEntries(
    kinds.map((kind) => [
      kind,
      isOpen && !borrows ? readSection(text, value, kind) : closed(),
    ]),
  ) as Record<Kind, OpenSection>;
  const indent = isOpen ? columnOf(text, value.range![0]) : 0;
  return {
    name,
    sections: Object.fromEntries(
      kinds.map((kind) => {
        const { rows, isClosed } = open[kind];
        return [kind, { rows, isClosed }];
      }),
    ) as Record<Kind, Section>,
    hasOtherFiles: has("env_file"),
    open,
    end: isOpen ? lineEnd(text, contentEnd(text, value)) : 0,
    indent,
    step: Math.max(indent - columnOf(text, key.range![0]), 2),
  };
}

const closed = (): OpenSection => ({
  rows: [],
  items: [],
  isClosed: true,
  isFlow: false,
  isList: false,
  indent: 0,
  quotes: "",
});

function readSection(text: string, part: YAMLMap, kind: Kind): OpenSection {
  const pair = part.items.find(
    ({ key }) => isScalar(key) && key.value === keys[kind],
  ) as Pair<Scalar, Node | null> | undefined;
  if (!pair)
    return { ...closed(), isClosed: false, isList: kind !== "settings" };
  const { value } = pair;
  const isRightShape =
    isSeq(value) ||
    (kind === "settings" && isMap(value) && !borrowsFrom(value));
  if (!isRightShape || isShared(value) || hasShared(value)) return closed();

  const isList = isSeq(value);
  const isFlow = Boolean(value.flow);
  const items: Item[] = [];
  for (const [index, entry] of value.items.entries()) {
    const id = `${kind}-${index}`;
    const item = isList
      ? readEntry(text, entry as Node | null, kind, id, isFlow)
      : readSetting(text, entry as Pair<Node, Node | null>, id, isFlow);
    if (!item) return closed();
    items.push(item);
  }
  const names = items.map(({ row }) => row.left);
  if (kind === "settings" && new Set(names).size < names.length) {
    return closed();
  }
  const last = value.items.at(-1) as Pair | Node | undefined;
  const lastScalar = last && "key" in last ? last.value : last;
  return {
    rows: items.map(({ row }) => row),
    isClosed: false,
    items,
    range: [pair.key.range![0], contentEnd(text, value)],
    isFlow,
    isList,
    indent: items[0] ? columnOf(text, items[0].range[0]) : 0,
    quotes: isScalar(lastScalar) ? quotesOf(lastScalar) : "",
  };
}

/** A setting in the form `NAME: value`. */
function readSetting(
  text: string,
  { key, value }: Pair<Node, Node | null>,
  id: string,
  isFlow: boolean,
): Item | undefined {
  if (!isScalar(key) || (value !== null && !isScalar(value))) return undefined;
  const left = String(key.value);
  const range: [number, number] = [
    key.range![0],
    Math.max(contentEnd(text, key), value ? contentEnd(text, value) : 0),
  ];
  // Without a value, Compose takes it from where the app is started.
  if (!value || value.value === null) {
    const row: Row = { id, left, right: "", keptAs: left };
    return { row, range, write: () => [] };
  }
  const described = describeValue(written(value));
  return {
    row: { id, left, ...described, ...(isLong(value) && { isFixed: true }) },
    range,
    write: ({ right }) => [
      {
        from: value.range![0],
        to: contentEnd(text, value),
        text: quote(escape(right), quotesOf(value), isFlow),
      },
    ],
  };
}

/** An entry of a list. */
function readEntry(
  text: string,
  node: Node | null,
  kind: Kind,
  id: string,
  isFlow: boolean,
): Item | undefined {
  if (!node?.range) return undefined;
  let start = node.range[0];
  if (!isFlow) {
    const line = lineStart(text, start);
    const dash = /^\s*-\s+$/.exec(text.slice(line, start));
    if (!dash) return undefined;
    start = line + dash[0].indexOf("-");
  }
  const range: [number, number] = [start, contentEnd(text, node)];
  if (isMap(node)) return readLongEntry(text, node, kind, { id, range });
  if (!isScalar(node)) return undefined;

  const whole = written(node);
  const row = isLong(node)
    ? ({ id, left: whole, right: "", isFixed: true } satisfies Row)
    : readShortEntry(whole, kind, id);
  const options = kind === "folders" ? split(whole).slice(2) : [];
  return {
    row,
    range,
    write: (next) => [
      {
        from: node.range![0],
        to: contentEnd(text, node),
        text: quote(joinEntry(kind, next, options), quotesOf(node), isFlow),
      },
    ],
  };
}

function readShortEntry(whole: string, kind: Kind, id: string): Row {
  if (kind === "settings") {
    const at = whole.indexOf("=");
    if (at < 0) return { id, left: whole, right: "", keptAs: whole };
    return {
      id,
      left: whole.slice(0, at),
      ...describeValue(whole.slice(at + 1)),
    };
  }
  if (kind === "addresses") {
    const sides = lastColon.exec(whole);
    if (!sides) return { id, left: whole, right: "", isFixed: true };
    return { id, left: sides[1] ?? "", right: sides[2]! };
  }
  const [left = "", right, options = ""] = split(whole);
  // Without a place on the machine, Docker makes one of its own.
  if (right === undefined) return { id, left: "", right: left, isFixed: true };
  return {
    id,
    ...describeFolder(left, right),
    ...(options.split(",").includes("ro") && { isReadOnly: true }),
  };
}

/** The long form of a folder or an address, with a line for each side. */
function readLongEntry(
  text: string,
  node: YAMLMap,
  kind: Kind,
  { id, range }: { id: string; range: [number, number] },
): Item | undefined {
  if (kind === "settings") return undefined;
  const sides =
    kind === "folders" ? ["source", "target"] : ["published", "target"];
  const [left, right] = sides.map((side) => node.get(side, true));
  const isPlain =
    isScalar(left) &&
    isScalar(right) &&
    (kind === "addresses" || node.get("type") === "bind");
  const word = (side: unknown) => (isScalar(side) ? written(side) : "");
  const [from, to] = [word(left), word(right)];
  const row = {
    ...(kind === "folders"
      ? describeFolder(from, to)
      : { left: from, right: to }),
    ...(!isPlain && { isFixed: true as const }),
  };
  return {
    row: {
      id,
      ...row,
      ...(node.get("read_only") === true && { isReadOnly: true }),
    },
    range,
    write: (wanted) =>
      (
        [
          [left, row.left, wanted.left],
          [right, row.right, wanted.right],
        ] as const
      ).flatMap(([side, old, next]) =>
        isScalar(side) && old !== next
          ? {
              from: side.range![0],
              to: contentEnd(text, side),
              text: quote(
                kind === "folders" ? escape(next) : next,
                quotesOf(side),
                Boolean(node.flow),
              ),
            }
          : [],
      ),
  };
}

/** Whether it is a place on the machine, and not the name of one that Docker manages. */
export const isFolder = (left: string) => /^([/.~]|\$\{)/.test(left);

function describeFolder(
  left: string,
  right: string,
): Pick<Row, "left" | "right" | "isFixed"> {
  const [from, to] = [readable(left), readable(right)];
  return isFolder(left) && from !== undefined && to !== undefined
    ? { left: from, right: to }
    : { left, right, isFixed: true };
}

function joinEntry(
  kind: Kind,
  { left, right }: Row,
  options: string[] = [],
): string {
  if (kind === "settings") return `${left}=${escape(right)}`;
  if (kind === "addresses") return left === "" ? right : `${left}:${right}`;
  return [escape(left), escape(right), ...options].join(":");
}

/** The last colon separates the side of the app, which has none itself outside of `${NAME:-80}`. */
const lastColon = /^(?:(.*):)?((?:\$\{[^}]*\}|[^:{}])+)$/s;

/** Splits at colons, but not inside `${NAME:-value}` or an address such as [::1]. */
function split(entry: string): string[] {
  const pieces = entry.match(/(?:\$\{[^}]*\}|\[[^\]]*\]|[^:])+/g);
  return pieces ?? [entry];
}

/** A value that comes from outside as a whole. With `${NAME:-value}` some of it is in the file. */
const reference = /^\$(?:\{([A-Za-z_]\w*)(?::?\?[^{}]*)?\}|([A-Za-z_]\w*))$/;
const wellFormed = /\$\{[A-Za-z_]\w*[^{}]*\}/;

/** How Compose writes a value, where a dollar sign starts a name and two of them are one. */
function escape(value: string): string {
  return value
    .split(new RegExp(`(${wellFormed.source})`))
    .map((piece, i) => (i % 2 ? piece : piece.replaceAll("$", "$$$$")))
    .join("");
}

function describeValue(value: string): Omit<Row, "id" | "left"> {
  const kept = reference.exec(value);
  if (kept) return { right: value, keptAs: kept[1] ?? kept[2]! };
  const right = readable(value);
  return right === undefined ? { right: value, isFixed: true } : { right };
}

/** The value with plain dollar signs, or undefined when it couldn't be written back like that. */
function readable(value: string): string | undefined {
  const plain = value.replaceAll("$$", "$");
  // A dollar sign that no name can follow stands for itself.
  const same = value.replace(/\$\$|\$(?![A-Za-z_{])/g, "$$$$");
  return escape(plain) === same ? plain : undefined;
}

/** The value as the file has it. For example 1.10 stays that, and doesn't become 1.1. */
const written = (node: Scalar): string =>
  typeof node.value === "string"
    ? node.value
    : (node.source ?? String(node.value));

function isLong({ type, value }: Scalar): boolean {
  return (
    type === Scalar.BLOCK_FOLDED ||
    type === Scalar.BLOCK_LITERAL ||
    (typeof value === "string" && /[\r\n]/.test(value))
  );
}

function quotesOf({ type }: Scalar): Quotes {
  if (type === Scalar.QUOTE_DOUBLE) return '"';
  return type === Scalar.QUOTE_SINGLE ? "'" : "";
}

/** Words, numbers, dates and times that YAML or Compose would make something else of. */
const special =
  /^(y|n|yes|no|on|off|true|false|null|~|[-+.]?\d.*|[-+]?\.(inf|nan))$/i;

function quote(value: string, quotes: Quotes, isFlow: boolean): string {
  if (quotes === "'" && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value)) {
    return `'${value.replaceAll("'", "''")}'`;
  }
  if (quotes === "") {
    const isWhole = /^(0|[1-9]\d{0,14})$/.test(value);
    const isSafe =
      /^[\p{L}\p{N}_/.$~]/u.test(value) &&
      !/[\p{Cc}\p{Zl}\p{Zp}]|:(\s|$)|\s#|\s$/u.test(value) &&
      !(isFlow && /[,[\]{}]/.test(value)) &&
      !special.test(value);
    if (isWhole || isSafe) return value;
  }
  return JSON.stringify(value);
}

/** Whether it takes entries from another place with "<<". */
const borrowsFrom = ({ items }: YAMLMap) =>
  items.some(
    ({ key }) => isScalar(key) && (key.source === "<<" || key.value === "<<"),
  );

/** What the anchor of one place changes in another can't be shown in a form. */
function isShared(node: Node): boolean {
  return (
    isAlias(node) ||
    Boolean((node as { anchor?: string }).anchor) ||
    Boolean(node.tag)
  );
}

function hasShared(node: Node | null): boolean {
  if (!node || !isCollection(node)) return false;
  return (node as YAMLMap | YAMLSeq).items.some((item) => {
    const nodes =
      "key" in (item as Pair)
        ? [(item as Pair).key, (item as Pair).value]
        : [item];
    return (nodes as (Node | null)[]).some(
      (one) => one && (isShared(one) || hasShared(one)),
    );
  });
}

const lineStart = (text: string, at: number) =>
  text.lastIndexOf("\n", at - 1) + 1;
const columnOf = (text: string, at: number) => at - lineStart(text, at);

/** Where the line ends, before its line break. */
function lineEnd(text: string, at: number): number {
  const end = text.indexOf("\n", at);
  if (end < 0) return text.length;
  return text[end - 1] === "\r" ? end - 1 : end;
}

/** Where the line after this one starts. */
function nextLine(text: string, at: number): number {
  const end = text.indexOf("\n", at);
  return end < 0 ? text.length : end + 1;
}

/** Some nodes reach over the spaces and line breaks after them. */
function contentEnd(text: string, node: Node): number {
  let end = lastOf(node).range![1];
  while (end > node.range![0] && /\s/.test(text[end - 1]!)) end--;
  return end;
}

/** The end of a block is the end of its last entry, because comments can follow. */
function lastOf(node: Node): Node {
  if (!isCollection(node) || (node as YAMLMap).flow) return node;
  const last = (node as YAMLMap | YAMLSeq).items.at(-1) as
    Pair<Node, Node | null> | Node | undefined;
  if (!last) return node;
  if (!("key" in last)) return lastOf(last);
  return last.value?.range ? lastOf(last.value) : last.key;
}

function writePart(text: string, part: OpenPart, rows: Rows): Splice[] {
  const wanted = rows[part.name];
  if (!wanted) return [];
  const existing: Splice[] = [];
  const added: Splice[] = [];
  for (const kind of kinds) {
    const section = part.open[kind];
    if (section.isClosed) continue;
    if (section.range)
      existing.push(...writeSection(text, section, wanted[kind], kind));
    else added.push(...addSection(text, part, wanted[kind], kind));
  }
  // A new section starts where the last existing one ends, so it comes after its new entries.
  return [...existing, ...added];
}

function writeSection(
  text: string,
  section: OpenSection,
  wanted: Row[],
  kind: Kind,
): Splice[] {
  const { items, isFlow, indent } = section;
  const kept = new Map(wanted.map((row) => [row.id, row]));
  const added = wanted.filter(
    ({ id }) => !items.some(({ row }) => row.id === id),
  );
  if (items.length > 0 && wanted.length === 0) {
    return [removeLines(text, section.range!)];
  }
  const splices = items.flatMap((item, i): Splice[] => {
    const row = kept.get(item.row.id);
    if (row) {
      const isSame = row.left === item.row.left && row.right === item.row.right;
      return isSame ? [] : item.write(clean(row, kind));
    }
    if (!isFlow) return [removeLines(text, item.range)];
    // One comma goes with it: the next one, or at the end the one before it.
    const after = items[i + 1];
    if (after) return [{ from: item.range[0], to: after.range[0], text: "" }];
    const before = items.slice(0, i).findLast(({ row }) => kept.has(row.id));
    const from = before ? before.range[1] : item.range[0];
    return [{ from, to: item.range[1], text: "" }];
  });
  if (added.length === 0) return splices;

  const entries = added.map((row) => writeEntry(section, row, kind));
  const last = items.at(-1);
  if (isFlow) {
    const isAlone = !items.some(({ row }) => kept.has(row.id));
    const at = last?.range[1] ?? section.range![1] - 1;
    const joined = entries.join(", ");
    splices.push({ from: at, to: at, text: isAlone ? joined : `, ${joined}` });
  } else if (last) {
    const lines = entries.map((entry) => " ".repeat(indent) + entry);
    splices.push(insertLines(text, lineEnd(text, last.range[1]), lines));
  }
  return splices;
}

function addSection(
  text: string,
  { indent, step, end }: OpenPart,
  added: Row[],
  kind: Kind,
): Splice[] {
  if (added.length === 0) return [];
  const section = { isList: kind !== "settings", isFlow: false, quotes: "" };
  const lines = [
    `${" ".repeat(indent)}${keys[kind]}:`,
    ...added.map(
      (row) =>
        " ".repeat(indent + step) +
        writeEntry(section as OpenSection, row, kind),
    ),
  ];
  return [insertLines(text, end, lines)];
}

function writeEntry(
  { isList, isFlow, quotes }: OpenSection,
  row: Row,
  kind: Kind,
): string {
  const { left, right } = clean(row, kind);
  if (isList) {
    // Without quotes, some readers of YAML take 22:22 for a time.
    const style = quotes || (kind === "addresses" ? '"' : "");
    const written = quote(
      joinEntry(kind, { ...row, left, right }, row.isReadOnly && ["ro"]),
      style,
      isFlow,
    );
    return isFlow ? written : `- ${written}`;
  }
  return `${quote(left, "", isFlow)}: ${quote(escape(right), quotes, isFlow)}`;
}

/** The keyboard of a phone likes to add a space, which would name another folder. */
const clean = (row: Row, kind: Kind): Row => ({
  ...row,
  left: row.left.trim(),
  right: kind === "settings" ? row.right : row.right.trim(),
});

function removeLines(text: string, [start, end]: [number, number]): Splice {
  const from = lineStart(text, start);
  return { from, to: nextLine(text, end), text: "" };
}

/** Adds lines below the line that ends here. */
function insertLines(text: string, end: number, lines: string[]): Splice {
  const at = nextLine(text, end);
  const lineBreak = lineBreakOf(text);
  return { from: at, to: at, text: lines.join(lineBreak) + lineBreak };
}

const lineBreakOf = (text: string) => (text.includes("\r\n") ? "\r\n" : "\n");

function apply(text: string, splices: Splice[]): string {
  let result = "";
  let at = 0;
  for (const { from, to, text: next } of splices.toSorted(
    (a, b) => a.from - b.from,
  )) {
    result += text.slice(at, Math.max(from, at)) + next;
    at = Math.max(at, to);
  }
  return result + text.slice(at);
}

/** Reads the result again: the rows must be the ones that were asked for, and the rest as before. */
function isAsWanted(before: string, after: string, rows: Rows): boolean {
  const form = readForm(after);
  if (!form) return false;
  const words = (list: Row[], kind: Kind) =>
    JSON.stringify(
      list
        .map((row) => clean(row, kind))
        .map(({ left, right }) => [left, right]),
    );
  const isRight = Object.entries(rows).every(([name, sections]) => {
    const part = form.parts.find((one) => one.name === name);
    return kinds.every((kind) => {
      const section = part?.sections[kind];
      if (!section || section.isClosed) return sections[kind].length === 0;
      return words(section.rows, kind) === words(sections[kind], kind);
    });
  });
  return isRight && rest(before) === rest(after);

  function rest(text: string): string {
    const all = parse(text).toJS() as {
      services: Record<string, Record<string, unknown> | null>;
    };
    // In a closed section nothing may change, so that one has to be the same too.
    for (const { name, sections } of readForm(text)?.parts ?? []) {
      const service = all.services[name];
      for (const kind of kinds) {
        if (service && !sections[kind].isClosed) delete service[keys[kind]];
      }
    }
    return JSON.stringify(all);
  }
}
