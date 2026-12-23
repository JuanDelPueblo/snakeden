import {
  isMap,
  isScalar,
  isSeq,
  type Node,
  type Pair,
  parseDocument,
  type Scalar,
  stringify,
  type YAMLMap,
} from "yaml";
import { asData, type Data, isData, readYaml } from "./data.ts";

/**
 * Adds, changes and removes a service of a Compose file, and touches no other line. Each function answers
 * undefined when the file is written in a way that it can't change safely. Whatever it answers was read
 * again, and says exactly what it should.
 */
export function addService(
  text: string,
  name: string,
  service: Data,
): string | undefined {
  const file = open(text);
  const last = file?.services.items.at(-1) as Pair<Scalar, Node> | undefined;
  if (!file || !last || file.services.flow || !last.value) return undefined;
  const { newLine } = file;
  const indent = file.columnOf(last.key.range![0]);
  // Two services on the way tell how the file is spaced, and so does how a service begins.
  const inner = isMap(last.value)
    ? file.columnOf((last.value.items[0]?.key as Node).range![0])
    : 0;
  const step =
    inner > indent && !(last.value as YAMLMap).flow ? inner - indent : 2;
  const lines = stringify({ [name]: service }, { indent: step, lineWidth: 0 })
    .trimEnd()
    .split("\n")
    .map((line) => (line ? " ".repeat(indent) + line : ""));
  const end = file.endOf(last);
  const first = file.services.items[0] as Pair<Scalar, Node>;
  const isSpaced =
    file.services.items.length === 1 ||
    /\n[ \t]*\r?\n/.test(text.slice(file.endOf(first), last.key.range![0]));
  const next =
    text.slice(0, end) +
    (isSpaced ? newLine : "") +
    newLine +
    lines.join(newLine) +
    (text.slice(end) || newLine);
  return checked(text, next, (services) => ({ ...services, [name]: service }));
}

/** Sets texts of a service, by the place where each one is, such as `["command", 0]`. */
export function changeService(
  text: string,
  name: string,
  changes: { path: (string | number)[]; to: string }[],
): string | undefined {
  const file = open(text);
  const pair = file?.find(name);
  if (!file || !pair) return undefined;
  const splices: { from: number; to: number; value: string }[] = [];
  for (const { path, to } of changes) {
    let node: unknown = pair.value;
    for (const step of path) {
      if (!isMap(node) && !isSeq(node)) return undefined;
      node = node.get(step, true);
    }
    // Others may use what has an anchor, and an alias belongs to somebody else.
    if (!isScalar(node) || !node.range || node.anchor) return undefined;
    if (node.value === to) continue;
    const [from, end] = node.range;
    const old = text.slice(from, end);
    // Its last line break belongs to the block.
    const rest = /^[|>]/.test(old) ? /[ \t\r\n]*$/.exec(old)![0] : "";
    splices.push({ from, to: end - rest.length, value: to });
  }
  const write = (spell: (value: string) => string) => {
    let next = text;
    for (const { from, to, value } of splices.toSorted(
      (a, b) => b.from - a.from,
    )) {
      next = next.slice(0, from) + spell(value) + next.slice(to);
    }
    return checked(text, next, wanted);
  };
  const wanted = (services: Data) => {
    const copy = structuredClone(services);
    for (const { path, to } of changes) {
      let place = copy[name] as Record<string | number, unknown>;
      for (const step of path.slice(0, -1)) {
        place = place[step] as Record<string | number, unknown>;
      }
      place[path.at(-1)!] = to;
    }
    return copy;
  };
  // Without quotes where that says the same, as most people write it.
  return write((value) => value) ?? write(JSON.stringify);
}

export function removeService(text: string, name: string): string | undefined {
  const file = open(text);
  const pair = file?.find(name);
  if (!file || !pair || file.services.flow) return undefined;
  const { items } = file.services;
  if (items.length < 2) return undefined;
  const lines = text.split("\n");
  const lineAt = (offset: number) =>
    text.slice(0, offset).split("\n").length - 1;
  let from = lineAt(pair.key.range![0]);
  const to = lineAt(file.endOf(pair)) + 1;
  // What stands directly above it is about it. But above the first one, it may be about all of them.
  if (pair !== items[0]) {
    while (/^\s*#/.test(lines[from - 1] ?? "")) from--;
  }
  const isBlank = (line: string | undefined) => line?.trim() === "";
  // One gap goes with it.
  if (isBlank(lines[from - 1])) {
    if (to >= lines.length - 1 || isBlank(lines[to])) from--;
  }
  lines.splice(from, to - from);
  return checked(text, lines.join("\n"), ({ [name]: _, ...others }) => others);
}

function open(text: string) {
  const document = parseDocument(text, { merge: true });
  if (document.errors.length > 0 || !isMap(document.contents)) return undefined;
  const services = document.contents.get("services", true) as unknown;
  if (!isMap(services) || services.items.length === 0) return undefined;
  const isPlain = services.items.every(
    ({ key }) => isScalar(key) && key.range && typeof key.value === "string",
  );
  if (!isPlain) return undefined;
  return {
    services: services as YAMLMap,
    newLine: text.includes("\r\n") ? "\r\n" : "\n",
    columnOf: (offset: number) =>
      offset - (text.lastIndexOf("\n", offset - 1) + 1),
    /** The end of the last line that says something of an entry. */
    endOf({ key, value }: Pair<Scalar, Node>): number {
      const [, end] = value?.range ?? key.range!;
      const said = text.slice(0, end).trimEnd().length;
      const next = text.indexOf("\n", said);
      const line = next < 0 ? text.length : next;
      return text[line - 1] === "\r" ? line - 1 : line;
    },
    find: (name: string) =>
      services.items.find(({ key }) => (key as Scalar).value === name) as
        Pair<Scalar, Node> | undefined,
  };
}

function checked(
  before: string,
  after: string,
  wanted: (services: Data) => Data,
): string | undefined {
  const [old, now] = [readYaml(before), readYaml(after)];
  if ("mistake" in old || "mistake" in now || !isData(old.data.services)) {
    return undefined;
  }
  const expected = { ...old.data, services: wanted(asData(old.data.services)) };
  return Bun.deepEquals(now.data, expected) ? after : undefined;
}
