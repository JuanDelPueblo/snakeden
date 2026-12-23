import { isMap, isScalar, isSeq } from "yaml";

/** Reads the parts of a Compose file that can be written in several ways. */

/** Text of a node, whatever kind it is. */
export const textOf = (node: unknown): string | undefined =>
  isScalar(node) && node.value !== null ? String(node.value) : undefined;
export const itemsOf = (node: unknown): unknown[] =>
  isSeq(node) ? node.items : [];
export const pairsOf = (node: unknown): [string, unknown][] =>
  isMap(node)
    ? node.items.map(({ key, value }) => [textOf(key) ?? "", value])
    : [];

export type Parts = {
  type: "volume" | "bind";
  source?: string;
  target: string;
  /** What stands behind the target, such as "ro". */
  options: string[];
  /** Only this part of a volume. */
  subpath?: string;
};

/** Undefined for what isn't a folder on a disk. */
export function partsOf(entry: unknown): Parts | undefined {
  if (isScalar(entry)) {
    // A colon can also be in a variable, as in "${NAME:-value}".
    const pieces =
      String(entry.value).match(/(?:\$\{[^}]*\}|\{\{\w+\}\}|[^:])+/g) ?? [];
    if (pieces.length < 2) {
      return { type: "volume", target: pieces[0] ?? "", options: [] };
    }
    const [source = "", target = "", options = ""] = pieces;
    return {
      type: /^[./~$]|^\{\{/.test(source) ? "bind" : "volume",
      ...{ source, target, options: options.split(",").filter(Boolean) },
    };
  }
  if (!isMap(entry)) return undefined;
  const type = textOf(entry.get("type", true));
  if (type !== "volume" && type !== "bind") return undefined;
  const source = textOf(entry.get("source", true) ?? entry.get("src", true));
  const target = entry.get("target", true) ?? entry.get("dst", true);
  const isReadOnly = /^(true|yes|on)$/i.test(
    textOf(entry.get("read_only", true)) ?? "",
  );
  const bind = entry.get("bind", true) as unknown;
  const propagation = isMap(bind) && textOf(bind.get("propagation", true));
  const volume = entry.get("volume", true) as unknown;
  const subpath = isMap(volume) && textOf(volume.get("subpath", true));
  return {
    type,
    ...(source !== undefined && { source }),
    target: textOf(target) ?? "",
    options: [
      ...(isReadOnly ? ["ro"] : []),
      ...(propagation ? [propagation] : []),
    ],
    ...(subpath && { subpath }),
  };
}

export const isDevice = (path: string) => /^\/dev\//.test(path);
/** What an app here needs a permission for. The checks say which. */
export const isSystem = (path: string) =>
  /^\/($|(boot|etc|proc|run|sys|usr)(\/|$)|(root|var)$|var\/(lib|lib\/docker|lib\/snakeden|log|run)(\/|$))/.test(
    path,
  );

/** Where a port leads to, and whether the file says where it is on the machine. */
export function portOf(entry: unknown): {
  container?: number;
  protocol: string;
  /** The port of the machine. */
  published?: string;
} {
  if (isMap(entry)) {
    const container = Number(textOf(entry.get("target", true)));
    const protocol = textOf(entry.get("protocol", true)) ?? "tcp";
    return {
      ...(container > 0 && { container }),
      protocol,
      ...(entry.has("published") && {
        published: textOf(entry.get("published", true)),
      }),
    };
  }
  const text = textOf(entry) ?? "";
  const [, place, number, protocol = "tcp"] =
    /^(.*:)?(\d+)(?:\/(\w+))?$/.exec(text) ?? [];
  return {
    ...(number && { container: Number(number) }),
    protocol: protocol.toLowerCase(),
    ...(place && { published: place.slice(0, -1).split(":").at(-1) }),
  };
}

export function plainName(text: string): string {
  const name = text
    .replace(/[^\w.-]+/g, "-")
    .replace(/^[^a-z0-9]+/i, "")
    .replace(/[^a-z0-9]+$/i, "")
    .slice(0, 60);
  return name || "data";
}
