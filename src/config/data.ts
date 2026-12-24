import {
  type Document,
  isCollection,
  isMap,
  isNode,
  isScalar,
  LineCounter,
  type Pair,
  parseDocument,
} from "yaml";

export type Data = Record<string, unknown>;
export type Path = (string | number)[];

export const isData = (value: unknown): value is Data =>
  typeof value === "object" && value !== null && !Array.isArray(value);
export const asData = (value: unknown): Data => (isData(value) ? value : {});
export const asList = (value: unknown): unknown[] =>
  Array.isArray(value) ? value : [];

export type Yaml =
  | { data: Data; lineOf: (path: Path) => number }
  | { mistake: string; line?: number };

/** Reads a YAML file that holds names with values, as Compose and Traefik do. */
export function readYaml(text: string): Yaml {
  const lines = new LineCounter();
  const document = parseDocument(text, { lineCounter: lines, merge: true });
  const [mistake] = document.errors;
  if (mistake) {
    // The rest of the message repeats the lines around the place.
    const [sentence = ""] = mistake.message.split(/ at line \d+/);
    return {
      mistake: `The file isn't valid YAML. ${sentence}.`,
      line: lines.linePos(mistake.pos[0]).line,
    };
  }
  let data: unknown;
  try {
    data = document.toJS() ?? {};
  } catch {
    // An alias without an anchor, or one that would grow without an end.
    return { mistake: "The aliases in this file can't be resolved." };
  }
  if (isCircular(data)) {
    return { mistake: "An alias in this file leads back to itself." };
  }
  if (!isData(data)) {
    return { mistake: "This file needs names with values, such as services:." };
  }
  return {
    data,
    lineOf: (path) => lines.linePos(positionOf(document, path)).line,
  };
}

/** Whoever follows such data never comes to an end. */
function isCircular(
  value: unknown,
  around = new Set<unknown>(),
  done = new Set<unknown>(),
): boolean {
  if (typeof value !== "object" || value === null || done.has(value)) {
    return false;
  }
  if (around.has(value)) return true;
  around.add(value);
  const found = Object.values(value).some((one) =>
    isCircular(one, around, done),
  );
  around.delete(value);
  done.add(value);
  return found;
}

/** Where the entry at this path is, or the closest thing around it that the file itself has. */
function positionOf(document: Document, path: Path): number {
  let position = 0;
  let node: unknown = document.contents;
  for (const step of path) {
    if (!isCollection(node)) break;
    if (isMap(node)) {
      const pair = (node.items as Pair[]).find(
        ({ key }) => isScalar(key) && String(key.value) === String(step),
      );
      if (!pair) break;
      if (isNode(pair.key)) position = pair.key.range?.[0] ?? position;
      node = pair.value;
    } else {
      node = node.items[Number(step)];
      if (isNode(node)) position = node.range?.[0] ?? position;
    }
  }
  return position;
}

/** The variables that Compose would put into this text. With `${NAME:-value}` it can do without one. */
export function variablesIn(
  text: string,
): { name: string; isNeeded: boolean }[] {
  return [
    ...text
      .replaceAll("$$", "")
      .matchAll(/\$(?:([A-Za-z_]\w*)|\{([A-Za-z_]\w*)(:?[-+?])?([^}]*))/g),
  ].flatMap(([, plain, name, sign = "", rest = ""]) => [
    { name: (plain ?? name)!, isNeeded: !/[-+]/.test(sign) },
    ...variablesIn(rest),
  ]);
}

/** Every text in the data, with the place where it is. */
export function* textsIn(
  value: unknown,
  path: Path = [],
): Generator<{ text: string; path: Path }> {
  if (typeof value === "string") yield { text: value, path };
  else if (Array.isArray(value)) {
    for (const [i, one] of value.entries()) yield* textsIn(one, [...path, i]);
  } else if (isData(value)) {
    for (const [key, one] of Object.entries(value)) {
      yield* textsIn(one, [...path, key]);
    }
  }
}
