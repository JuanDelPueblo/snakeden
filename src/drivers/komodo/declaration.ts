import type { Types } from "komodo_client";
import type { Source } from "./layout.ts";

/** A `[[stack]]` entry of a config file, as Komodo reads it. */
export type Declaration = {
  name: string;
  description?: string;
  tags?: string[];
  /** The names of other entries that have to be started first. */
  after?: string[];
  config?: Partial<Types.StackConfig> & { server?: string };
};

type Table = Record<string, unknown>;

/** Komodo takes a backslash literally in a text between three quotes, unlike TOML itself. */
function readToml(text: string): Table {
  const plain = text
    .split('"""')
    .map((part, i) => (i % 2 ? part.replaceAll("\\", "\\\\") : part))
    .join('"""');
  return Bun.TOML.parse(plain) as Table;
}

/**
 * Why Komodo can't keep this password. Compose gets the value between single quotes, and Komodo hides it in
 * what it shows only when it comes out of there unchanged.
 */
export function secretProblem(value: string): string | undefined {
  if (/['$\\]/.test(value)) return "Leave out ', $ and \\.";
  // Komodo looks for the name of another password between these.
  if (/\[\[|\]\]/.test(value)) return "Leave out [[ and ]].";
  if (value.includes(" #")) return "Leave out the space before #.";
  if (value.trim() !== value) {
    return "Leave out the spaces at the start and the end.";
  }
  if (/\p{Cc}/u.test(value)) return "Leave out line breaks and tabs.";
  return value.length > 10_000 ? "Use at most 10,000 characters." : undefined;
}

const listOf = (table: Table, key: string) =>
  (Array.isArray(table[key]) ? table[key] : []) as Declaration[];

/** The apps that a file declares. A file that can't be read declares none here. */
export function declaredApps(text: string): Declaration[] {
  try {
    return listOf(readToml(text), "stack");
  } catch {
    return [];
  }
}

/** The names of the entries that wait for this one. Without it, Komodo 2.4 refuses the whole config. */
export function waitingFor(text: string, name: string): string[] {
  try {
    const file = readToml(text);
    return ["stack", "deployment"]
      .flatMap((kind) => listOf(file, kind))
      .filter(({ after }) => Array.isArray(after) && after.includes(name))
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

export function writeDeclaration(app: {
  name: string;
  server: string;
  tags: string[];
  /** Where its Compose file is in the repository. */
  folder: string;
  fileName: string;
  source: Source;
  /** The names of the stored secrets, by the names that the Compose file uses. */
  secrets: Record<string, string>;
}): string {
  const line = (key: string, value: unknown) =>
    // A string in JSON is one in TOML too.
    `${key} = ${JSON.stringify(value)}\n`;
  const lines = [
    "[[stack]]\n",
    line("name", app.name),
    line("description", "Installed by SnakeDen"),
    app.tags.length > 0 ? line("tags", app.tags) : "",
    "[stack.config]\n",
    line("server", app.server),
    ...Object.entries(app.source).map(([key, value]) => line(key, value)),
    line("run_directory", app.folder),
    app.fileName === "compose.yaml" ? "" : line("file_paths", [app.fileName]),
    line("auto_pull", false),
  ];
  const environment = Object.entries(app.secrets)
    // Between single quotes, Compose changes nothing in a value.
    .map(([name, stored]) => `${name}='[[${stored}]]'\n`)
    .join("");
  if (environment) lines.push(`environment = """\n${environment}"""\n`);
  return lines.join("");
}

/**
 * Puts one entry at the end of a file. Undefined when the file reads differently afterwards in any
 * other way.
 */
export function addDeclaration(
  text: string,
  block: string,
): string | undefined {
  const start = text === "" ? "" : text.endsWith("\n") ? "\n" : "\n\n";
  const next = `${text}${start}${block}`;
  const [added] = declaredApps(block);
  const others = declaredApps(text);
  if (!added || others.some(({ name }) => name === added.name)) {
    return undefined;
  }
  return isSameBesides(next, text, others.length) ? next : undefined;
}

/**
 * Takes the one entry that `isWanted` out of the text of a file and leaves the rest as it is, byte for byte.
 * Undefined when that can't be proven, for example because the entry is written in an unusual way, or when
 * there are several.
 */
export function cutDeclaration(
  text: string,
  isWanted: (entry: Declaration) => boolean,
): string | undefined {
  const entries = declaredApps(text);
  const index = entries.findIndex(isWanted);
  if (index < 0 || entries.filter(isWanted).length > 1) return undefined;
  const headers = findHeaders(text);
  const starts = headers.filter(({ key }) => key === "[[stack]]");
  const start = starts[index]?.at;
  if (start === undefined) return undefined;
  const following = headers.find(
    ({ at, key }) => at > start && !/^\[\[?stack\./.test(key),
  );
  let before = text.slice(0, start);
  let end = text.length;
  if (following) {
    end = following.at;
    // Comments right above the next entry are about that one.
    for (;;) {
      const above = text.lastIndexOf("\n", end - 2) + 1;
      if (above <= start || !/^\s*#/.test(text.slice(above, end))) break;
      end = above;
    }
  } else {
    before = before.replace(/\n(?:[ \t]*\r?\n)+$/, "\n");
  }
  const next = before + text.slice(end);
  return isSameBesides(text, next, index) ? next : undefined;
}

/** Whether `more` reads like `less` with exactly one more entry, the one at this place in its list. */
function isSameBesides(more: string, less: string, index: number): boolean {
  try {
    const [a, b] = [readToml(more), readToml(less)];
    const [all, others] = [listOf(a, "stack"), listOf(b, "stack")];
    const rest = all.filter((_, at) => at !== index);
    delete a.stack;
    delete b.stack;
    return (
      rest.length === all.length - 1 &&
      Bun.deepEquals(rest, others, true) &&
      Bun.deepEquals(a, b, true)
    );
  } catch {
    return false;
  }
}

/** Every `[table]` and `[[entry]]` line with its place, but not what only looks like one inside a value. */
function findHeaders(text: string): { at: number; key: string }[] {
  const found: { at: number; key: string }[] = [];
  let depth = 0;
  let isLineStart = true;
  for (let i = 0; i < text.length;) {
    const rest = text[i]!;
    if (rest === "\n") {
      isLineStart = true;
      i++;
    } else if (rest === "#") {
      const end = text.indexOf("\n", i);
      i = end < 0 ? text.length : end;
    } else if (rest === '"' || rest === "'") {
      isLineStart = false;
      const triple = rest.repeat(3);
      if (text.startsWith(triple, i)) {
        // Komodo ends it at the next three quotes, whatever stands before them.
        const end = text.indexOf(triple, i + 3);
        i = end < 0 ? text.length : end + 3;
        // Up to two more quotes can belong to the text.
        while (text[i] === rest) i++;
      } else {
        i++;
        while (i < text.length && text[i] !== rest && text[i] !== "\n") {
          i += rest === '"' && text[i] === "\\" ? 2 : 1;
        }
        i++;
      }
    } else if (rest === "[" && isLineStart && depth === 0) {
      const end = text.indexOf("\n", i);
      const line = text.slice(i, end < 0 ? text.length : end);
      const [key = ""] = /^\[\[?[^\]]*\]\]?/.exec(line) ?? [];
      const at = text.lastIndexOf("\n", i) + 1;
      found.push({ at, key: key.replace(/[ \t"']/g, "") });
      i += line.length;
    } else {
      if (rest === "[" || rest === "{") depth++;
      if (rest === "]" || rest === "}") depth--;
      if (!/\s/.test(rest)) isLineStart = false;
      i++;
    }
  }
  return found;
}
