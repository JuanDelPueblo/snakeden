import {
  type Document,
  isMap,
  isPair,
  isScalar,
  isSeq,
  type Node,
  Pair,
  parseDocument,
  Scalar,
  visit,
  YAMLMap,
  YAMLSeq,
} from "yaml";

/** Changes the text of a Compose file, and leaves everything else in it as it is. */

/** Such as "{{url}}". */
const placeholder = /\{\{(\w+)\}\}/g;
export const placeholdersIn = (text: string) =>
  [...text.matchAll(placeholder)].map(([, name = ""]) => name);

/**
 * Numbers and words such as "true" stay the characters that the file has. Otherwise 0440 would come out
 * as 440.
 */
export const parse = (text: string): Document.Parsed =>
  parseDocument(text, { schema: "failsafe", customTags: ["null"] });

export const write = (document: Document): string =>
  document.toString({ lineWidth: 0, flowCollectionPadding: false });

/** Words, numbers, dates and times that some reader of YAML would make something else of. */
const special =
  /^(|y|n|yes|no|on|off|true|false|null|~|=|<<|[-+.]?\d.*|[-+]?\.(inf|nan))$/i;

/** Sets a text that comes out as exactly this text. */
export function setText(node: Scalar, value: string): Scalar {
  node.value = value;
  const isBlock =
    node.type === Scalar.BLOCK_LITERAL || node.type === Scalar.BLOCK_FOLDED;
  const needsQuotes =
    special.test(value) || /[\p{Cc}\p{Zl}\p{Zp}\uFEFF]/u.test(value);
  if (!isBlock || /[^\P{Cc}\n]/u.test(value)) {
    node.type = needsQuotes ? Scalar.QUOTE_DOUBLE : Scalar.PLAIN;
  }
  return node;
}

export const textNode = (value: string) => setText(new Scalar(value), value);

/** Compose takes a single dollar sign for the start of a name. */
export const escapeDollars = (value: string) => value.replaceAll("$", "$$$$");

/**
 * Fills in the placeholders that `values` has something for. An empty one removes the entry in which it
 * stands. The values are taken literally, unless they are in `raw`.
 */
export function fillIn(
  compose: string,
  values: Record<string, string>,
  raw: Record<string, string> = {},
): string {
  const document = parse(compose);
  visit(document, {
    Scalar(key, node) {
      if (key === "key" || typeof node.value !== "string") return;
      const text = node.value;
      const names = placeholdersIn(text).filter(
        (name) => Object.hasOwn(values, name) || Object.hasOwn(raw, name),
      );
      if (names.length === 0) return;
      if (
        names.some((name) => values[name] === "" && !Object.hasOwn(raw, name))
      ) {
        node.value = removed;
        return;
      }
      setText(
        node,
        text.replace(placeholder, (whole, name: string) =>
          names.includes(name)
            ? (raw[name] ?? escapeDollars(values[name]!))
            : whole,
        ),
      );
    },
  });
  prune(document.contents);
  return write(document);
}

/** Leaves out variables that have no value, as Compose does with a warning. */
export function dropVariables(compose: string, names: string[]): string {
  if (names.length === 0) return compose;
  const document = parse(compose);
  visit(document, {
    Scalar(key, node) {
      if (key === "key" || typeof node.value !== "string") return;
      const before = node.value;
      const text = names.reduce(
        (one, name) => one.replaceAll(`\${${name}}`, ""),
        before,
      );
      if (text !== before) setText(node, text);
    },
  });
  return write(document);
}

const removed = Symbol("removed");

/** Removes the marked entries, and lists that have become empty through that. */
function prune(node: unknown): boolean {
  if (isScalar(node)) return node.value === removed;
  if ((!isMap(node) && !isSeq(node)) || node.items.length === 0) return false;
  if (isMap(node)) {
    node.items = node.items.filter(({ value }) => !prune(value));
  } else {
    node.items = node.items.filter((one) => !prune(one));
  }
  return node.items.length === 0;
}

/** The entries of a list, or none. */
const itemsOf = (node: unknown) => (isSeq(node) ? node.items : []);

export const isFilled = (node: unknown): node is YAMLMap | YAMLSeq =>
  (isMap(node) || isSeq(node)) && node.items.length > 0;

/** The list or map under this key. An empty one makes way for a new one. */
export function collectionAt(
  map: YAMLMap,
  key: string,
  create: () => YAMLMap | YAMLSeq,
): YAMLMap | YAMLSeq {
  const existing = map.get(key, true) as unknown;
  if (isFilled(existing)) return existing;
  const made = create();
  setEntry(map, key, made);
  return made;
}

export function setEntry(map: YAMLMap, key: string, value: Node) {
  const pair = map.items.find(
    (one) => isScalar(one.key) && one.key.value === key,
  );
  if (pair) pair.value = value;
  else map.items.push(new Pair(textNode(key), value));
}

/** Everything here is taken literally, so a dollar sign in a label stays one. */
export function addLabels(service: YAMLMap, labels: Record<string, string>) {
  const list = collectionAt(service, "labels", () => new YAMLMap());
  for (const [name, plain] of Object.entries(labels)) {
    const value = escapeDollars(plain);
    if (isMap(list)) setEntry(list, name, textNode(value));
    else list.add(textNode(`${name}=${value}`));
  }
}

/** The names of the networks of a service, which are a list or a map in the file. */
export function networksOf(service: YAMLMap): YAMLMap {
  const now = service.get("networks", true) as unknown;
  const map = new YAMLMap();
  if (isFilled(now)) {
    for (const item of now.items) {
      if (isPair(item)) map.items.push(item as Pair);
      else map.items.push(new Pair(item, new Scalar(null)));
    }
  } else map.items.push(new Pair(textNode("default"), new Scalar(null)));
  return map;
}

/**
 * Writes out what aliases and "<<" stand for. Otherwise a change for one service would also arrive at
 * those that borrow from it. False when there were none.
 */
export function resolveAliases(document: Document.Parsed): boolean {
  let hasAlias = false;
  visit(document, {
    Alias() {
      hasAlias = true;
      return visit.BREAK;
    },
  });
  if (!hasAlias) return false;
  visit(document, {
    Alias: (_, alias) => alias.resolve(document)!.clone() as Node,
  });
  visit(document, {
    Node(_, node) {
      if ("anchor" in node) delete node.anchor;
    },
  });
  visit(document, { Map: (_, map) => mergeInto(map) });
  return true;
}

function mergeInto(map: YAMLMap) {
  const isMerge = ({ key }: Pair) => isScalar(key) && key.value === "<<";
  const merges = map.items.filter(isMerge);
  if (merges.length === 0) return;
  map.items = map.items.filter((pair) => !isMerge(pair));
  const sources = merges.flatMap(({ value }) =>
    isSeq(value) ? value.items : [value],
  );
  for (const source of sources) {
    if (!isMap(source)) continue;
    mergeInto(source);
    for (const pair of source.items) {
      if (isPair(pair) && !map.has(pair.key)) map.items.push(pair);
    }
  }
}

/** Gives a service another name, also where others wait for it. Its old name still works between them. */
export function renameService(compose: string, from: string, to: string) {
  const document = parse(compose);
  const services = (document.contents as unknown as YAMLMap).get(
    "services",
    true,
  ) as unknown as YAMLMap;
  for (const pair of services.items) {
    const service = pair.value;
    if (!isMap(service)) continue;
    const isIt = isScalar(pair.key) && pair.key.value === from;
    if (isIt) {
      (pair.key as Scalar).value = to;
      const networks = networksOf(service);
      for (const network of networks.items) {
        const name = isScalar(network.key) ? network.key.value : undefined;
        if (name === "proxy") continue;
        const settings = isMap(network.value) ? network.value : new YAMLMap();
        const aliases = collectionAt(settings, "aliases", () => new YAMLSeq());
        if (isSeq(aliases)) aliases.add(textNode(from));
        network.value = settings;
      }
      service.set("networks", networks);
    }
    for (const one of itemsOf(service.get("links", true))) {
      if (!isScalar(one)) continue;
      // Without an alias, the others know it by the name that it had.
      const [name, alias = from] = String(one.value).split(":");
      if (name === from) setText(one, `${to}:${alias}`);
    }
    const waits = service.get("depends_on", true) as unknown;
    if (isSeq(waits)) {
      for (const one of waits.items) {
        if (isScalar(one) && one.value === from) one.value = to;
      }
    } else if (isMap(waits)) {
      for (const { key } of waits.items) {
        if (isScalar(key) && key.value === from) key.value = to;
      }
    }
    for (const key of ["network_mode", "pid", "ipc"]) {
      const node = service.get(key, true) as unknown;
      if (isScalar(node) && node.value === `service:${from}`) {
        node.value = `service:${to}`;
      }
    }
  }
  return write(document);
}
