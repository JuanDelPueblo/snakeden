import {
  isMap,
  isScalar,
  isSeq,
  type Node,
  type Pair,
  parseDocument,
  type YAMLMap,
  type YAMLSeq,
} from "yaml";
import { asData, asList, type Data, isData } from "./data.ts";
import { type Middleware, readTraefik } from "./traefik.ts";

/**
 * Who can open an app. Nothing but its traefik.yaml says so, by the middlewares of its addresses. This is
 * also part of the page in the browser.
 */
export type Access =
  | "everyone"
  /** Another app of the machine asks for a login first. */
  | "login"
  | "tailscale"
  /** The file does something that these words don't fit. */
  | "by-hand";

export const accessLabels: Record<Access, string> = {
  everyone: "Everyone",
  login: "After a login",
  tailscale: "Only over Tailscale",
  "by-hand": "Set by hand",
};

/** What each one means for the person who chooses it. */
export const accessHints = ({
  login = "Another app",
  reach,
}: {
  login?: string;
  reach?: Reach;
} = {}): Record<Access, string> => ({
  everyone: `${whoIsEveryone[reach ?? "unknown"]} Only the app's own login protects it.`,
  login: `${login} asks for a login first.`,
  tailscale:
    "Only devices in your Tailscale network can open it. The address has to lead to the Tailscale address of the machine.",
  "by-hand":
    "Its traefik.yaml does something else. Change it there, so that nothing gets lost.",
});

/**
 * How far the Traefik of a machine is open: only to Tailscale, or to the internet for sure because the
 * machine itself has an address there. At home, only the router knows.
 */
export type Reach = "tailscale" | "internet" | "unknown";

const whoIsEveryone: Record<Reach, string> = {
  tailscale: "Everyone in your Tailscale network can open it.",
  internet: "Everyone on the internet can open it.",
  unknown:
    "Everyone who can reach the machine can open it. On a rented server, or if your router forwards to it, that is the whole internet.",
};

/** What the other apps of the machine have to do with it. */
export type AccessContext = {
  /** The name of its folder. */
  app: string;
  /** The app that puts a login in front of others. */
  login?: LoginApp;
  reach?: Reach;
  /** The file of another app names the middleware for Tailscale of this one. */
  isLent?: true;
  /** What each middleware does that isn't in the file itself. */
  middlewares: OtherMiddleware[];
};

type OtherMiddleware = Pick<Middleware, "name" | "kind" | "ranges"> & {
  /** It's from Traefik itself, so it stays when another app goes. */
  isShared?: true;
};

export type LoginApp = {
  /** The name of its folder. */
  app: string;
  /** For people. */
  name: string;
  middleware: string;
  /** It can ask for a login at the names below this one, and at none else. */
  domain?: string;
};

/** The addresses that Tailscale gives to devices. */
const tailscaleRanges = ["100.64.0.0/10", "fd7a:115c:a1e0::/48"];
/** These change a request or its answer, and keep nobody out. */
const harmless = new Set([
  ...["addPrefix", "buffering", "circuitBreaker", "compress"],
  ...["contentType", "errors", "grpcWeb", "headers", "inFlightReq"],
  ...["passTLSClientCert", "rateLimit", "redirectRegex", "redirectScheme"],
  ...["replacePath", "replacePathRegex", "retry", "stripPrefix"],
  "stripPrefixRegex",
]);

/** One that all apps share, or a new one for this app. */
const tailscaleName = ({ app, middlewares }: AccessContext) =>
  middlewares.find((one) => one.isShared && isTailscale(one))?.name ??
  ownTailscaleName(app);
export const ownTailscaleName = (app: string) => `${app}-tailscale`;
const isTailscale = ({ ranges = [] }: Pick<Middleware, "ranges">) =>
  ranges.length > 0 && ranges.every((one) => tailscaleRanges.includes(one));

/** Traefik takes the names of its files with and without the end. */
const plainName = (name: string) => name.replace(/@file$/, "");

/** What a middleware keeps out. Undefined when nobody can tell. */
function guards(
  text: string,
  { login, middlewares }: AccessContext,
): (name: string) => "login" | "tailscale" | "nobody" | undefined {
  const read = readTraefik(text);
  const own = "traefik" in read ? read.traefik.middlewares : [];
  const known = new Map(
    [...middlewares, ...own.filter(({ protocol }) => protocol === "http")].map(
      (one) => [one.name, one] as const,
    ),
  );
  return (full) => {
    const name = plainName(full);
    if (name === login?.middleware) return "login";
    const found = known.get(name);
    if (found && isTailscale(found)) return "tailscale";
    return harmless.has(found?.kind ?? "") ? "nobody" : undefined;
  };
}

/** Undefined when nobody opens the app at a web address, or the file can't be read. */
export function accessOf(
  text: string,
  context: AccessContext,
): Access | undefined {
  const read = readTraefik(text);
  if ("mistake" in read) return undefined;
  const { traefik } = read;
  const { routers } = traefik;
  if (!routers.some(({ protocol }) => protocol === "http")) return undefined;
  const guardOf = guards(text, context);
  const found = routers.map((router): Access => {
    if (router.protocol !== "http" || router.isSpecial) return "by-hand";
    const all = router.middlewares
      .map(guardOf)
      .filter((one) => one !== "nobody");
    if (all.length > 1) return "by-hand";
    return all.length === 0 ? "everyone" : (all[0] ?? "by-hand");
  });
  return new Set(found).size === 1 ? found[0] : "by-hand";
}

/** Whether a change lets strangers get to an app that something in front of it protects now. */
export function opensToEveryone(
  before: string,
  after: string,
  context: AccessContext,
): boolean {
  // They don't get to Traefik at all then.
  if (context.reach === "tailscale") return false;
  const now = accessOf(before, context) ?? "everyone";
  return now !== "everyone" && accessOf(after, context) === "everyone";
}

/** The host names in this file that somebody can open without Tailscale. */
export function hostsWithoutTailscale(
  text: string,
  context: AccessContext,
): string[] {
  const read = readTraefik(text);
  if ("mistake" in read) return [];
  const guardOf = guards(text, context);
  return read.traefik.routers
    .filter(
      ({ middlewares }) =>
        !middlewares.some((name) => guardOf(name) === "tailscale"),
    )
    .flatMap(({ hosts }) => hosts);
}

/** Whether the login works at all addresses in this file. */
export function canAskForLogin(
  text: string,
  { app, login }: AccessContext,
): boolean {
  if (!login || login.app === app) return false;
  const read = readTraefik(text);
  if ("mistake" in read) return false;
  const hosts = read.traefik.routers.flatMap(({ hosts }) => hosts);
  const { domain } = login;
  return (
    domain !== undefined &&
    hosts.every((host) => host === domain || host.endsWith(`.${domain}`))
  );
}

/**
 * The file with another access, and with everything else as it was. Undefined when that can't be done
 * safely, and a person has to change it.
 */
export function withAccess(
  text: string,
  access: Exclude<Access, "by-hand">,
  context: AccessContext,
): string | undefined {
  const now = accessOf(text, context);
  if (now === undefined || now === "by-hand") return undefined;
  if (now === access) return text;
  const { app, login, isLent } = context;
  if (access === "login" && !login) return undefined;
  const own = ownTailscaleName(app);
  const added =
    access === "login"
      ? login!.middleware
      : access === "tailscale"
        ? tailscaleName(context)
        : undefined;
  const definitions = asData(asData(asData(dataOf(text)).http).middlewares);
  const guardOf = guards(text, context);
  const isGuard = (name: string) => guardOf(name) !== "nobody";
  const isThere = own in definitions;
  const isMine = isThere && guardOf(own) === "tailscale";
  // A definition with this name does something else, and other files can use it.
  if (added === own && isThere && !isMine) return undefined;
  const isDefined = added === own && !isThere;
  const isGone = isMine && added !== own && !isLent;

  const wanted = structuredClone(dataOf(text));
  const http = asData(wanted.http);
  for (const router of Object.values(asData(http.routers))) {
    if (!isData(router)) return undefined;
    const list = [
      ...(added ? [added] : []),
      ...asList(router.middlewares)
        .map(String)
        .filter((name) => !isGuard(name)),
    ];
    if (list.length > 0) router.middlewares = list;
    else delete router.middlewares;
  }
  const rest = { ...definitions };
  if (isGone) delete rest[own];
  if (isDefined) {
    rest[own] = { ipAllowList: { sourceRange: tailscaleRanges } };
  }
  if (Object.keys(rest).length > 0) http.middlewares = rest;
  else delete http.middlewares;

  const written = writeAccess(text, {
    ...{ added, isGuard, own, isDefined, isGone },
  });
  return written !== undefined && isSame(dataOf(written), wanted)
    ? written
    : undefined;
}

function dataOf(text: string): Data {
  return asData(parseDocument(text, { merge: true }).toJS());
}

/** Without a look at the order of names. */
const isSame = (a: unknown, b: unknown): boolean =>
  isData(a) && isData(b)
    ? Object.keys(a).length === Object.keys(b).length &&
      Object.keys(a).every((key) => key in b && isSame(a[key], b[key]))
    : Array.isArray(a) && Array.isArray(b)
      ? a.length === b.length && a.every((one, i) => isSame(one, b[i]))
      : a === b;

type Splice = { from: number; to: number; text: string };

/** Replaces only the characters that have to change, so that comments and quotes stay. */
function writeAccess(
  file: string,
  change: {
    added: string | undefined;
    own: string;
    /** The file needs the middleware for Tailscale too. */
    isDefined: boolean;
    /** Nothing needs that anymore. */
    isGone: boolean;
    isGuard: (name: string) => boolean;
  },
): string | undefined {
  // Then the last line is like all others. It goes away again.
  const text = file.endsWith("\n") ? file : `${file}\n`;
  const break_ = text.includes("\r\n") ? "\r\n" : "\n";
  const root = parseDocument(text).contents;
  const http = isMap(root) ? root.get("http", true) : undefined;
  if (!isMap(http) || http.flow) return undefined;
  const routers = http.get("routers", true) as unknown;
  if (!isMap(routers)) return undefined;

  const splices: Splice[] = [];
  for (const { value } of routers.items) {
    if (!isMap(value)) return undefined;
    const splice = forRouter(text, break_, value, change);
    if (!splice) return undefined;
    splices.push(...splice);
  }
  const { own, isDefined, isGone } = change;
  const definitions = pairOf(http, "middlewares");
  const list = definitions?.value;
  if (isDefined) {
    const lines = (indent: string) => [
      `${indent}${own}:`,
      `${indent}  ipAllowList:`,
      `${indent}    sourceRange:`,
      ...tailscaleRanges.map((one) => `${indent}      - ${one}`),
    ];
    const isUsed = isMap(list) && list.items.length > 0;
    if (isUsed && list.flow) return undefined;
    if (definitions && !isUsed) return undefined;
    const first = isUsed ? startOf(list.items[0]!) : startOf(http.items[0]!);
    const indent = " ".repeat(first - lineStart(text, first));
    const at = lineStart(text, first);
    const made = isUsed
      ? lines(indent)
      : [`${indent}middlewares:`, ...lines(`${indent}  `)];
    splices.push({
      ...{ from: at, to: at },
      text: made.map((line) => line + break_).join(""),
    });
  } else if (isGone && isMap(list)) {
    const mine = pairOf(list, own);
    if (mine) {
      const gone = list.items.length === 1 ? definitions! : mine;
      if (list.flow && gone === mine) return undefined;
      splices.push(linesOf(text, gone));
    }
  }
  let result = text;
  // From the end, so that the places of the others stay right.
  for (const { from, to, text: put } of splices.toSorted(
    (a, b) => b.from - a.from || b.to - a.to,
  )) {
    result = result.slice(0, from) + put + result.slice(to);
  }
  return file.endsWith("\n") ? result : result.replace(/\r?\n$/, "");
}

function forRouter(
  text: string,
  break_: string,
  router: YAMLMap,
  {
    added,
    isGuard,
  }: { added: string | undefined; isGuard: (name: string) => boolean },
): Splice[] | undefined {
  const pair = pairOf(router, "middlewares");
  const list = pair?.value as unknown;
  if (pair && !isSeq(list)) return undefined;
  const items = isSeq(list) ? (list.items as Node[]) : [];
  if (!items.every((one) => isScalar(one) && one.range)) return undefined;
  const names = items.map((one) => String(isScalar(one) ? one.value : ""));
  const kept = names.filter((name) => !isGuard(name));

  if (!pair) {
    if (!added) return [];
    const rule = pairOf(router, "rule") ?? router.items[0];
    if (!rule) return undefined;
    if (router.flow) {
      const at = startOf(rule);
      return [{ from: at, to: at, text: `middlewares: [${added}], ` }];
    }
    const start = startOf(rule);
    const indent = " ".repeat(start - lineStart(text, start));
    const at = lineEnd(text, endOf(text, rule));
    const line = `${indent}middlewares: [${added}]${break_}`;
    return [{ from: at, to: at, text: line }];
  }
  if (isSeq(list) && list.flow) {
    if (hasComment(text, list)) return undefined;
    const all = [...(added ? [added] : []), ...kept];
    if (all.length === 0) {
      if (!router.flow) return [linesOf(text, pair)];
      return flowPair(text, router, pair);
    }
    const [from, to] = list.range!;
    // The names stay as they are written.
    const texts = items
      .filter((_, i) => !isGuard(names[i]!))
      .map(({ range }) => text.slice(range![0], range![1]));
    const inside = [...(added ? [added] : []), ...texts].join(", ");
    return [{ from, to, text: `[${inside}]` }];
  }
  if (kept.length === 0 && !added) return [linesOf(text, pair)];
  const splices: Splice[] = [];
  const [first] = items;
  if (added && first) {
    const at = lineStart(text, first.range![0]);
    const [dash = ""] = /^[ ]*- +/.exec(text.slice(at)) ?? [];
    if (!dash) return undefined;
    splices.push({ from: at, to: at, text: `${dash}${added}${break_}` });
  }
  for (const [i, { range }] of items.entries()) {
    if (!isGuard(names[i]!)) continue;
    const from = lineStart(text, range![0]);
    splices.push({ from, to: lineEnd(text, range![1]), text: "" });
  }
  return splices;
}

/** Whether a list in brackets has comments, which a new one wouldn't have. */
function hasComment(text: string, list: YAMLSeq): boolean {
  const [start, end] = list.range!;
  let at = start;
  for (const item of list.items as Node[]) {
    const [from, to] = item.range!;
    if (text.slice(at, from).includes("#")) return true;
    at = to;
  }
  return text.slice(at, end).includes("#");
}

/** Takes an entry out of `{ a: b, c: d }`. */
function flowPair(text: string, map: YAMLMap, pair: Pair): Splice[] {
  const at = map.items.indexOf(pair);
  const next = map.items[at + 1];
  const before = map.items[at - 1];
  if (next) return [{ from: startOf(pair), to: startOf(next), text: "" }];
  if (!before) return [];
  return [{ from: endOf(text, before), to: endOf(text, pair), text: "" }];
}

const pairOf = (map: YAMLMap, key: string) =>
  map.items.find((one) => isScalar(one.key) && one.key.value === key);
const startOf = ({ key }: Pair) => (key as Node).range![0];
/** Without the line breaks that belong to a block. */
function endOf(text: string, { key, value }: Pair): number {
  let end = ((value ?? key) as Node).range![1];
  while (/\s/.test(text[end - 1] ?? "")) end--;
  return end;
}
const lineStart = (text: string, at: number) =>
  text.lastIndexOf("\n", at - 1) + 1;
/** Behind the line break. */
const lineEnd = (text: string, at: number) => text.indexOf("\n", at) + 1;
const linesOf = (text: string, pair: Pair): Splice => ({
  from: lineStart(text, startOf(pair)),
  to: lineEnd(text, endOf(text, pair)),
  text: "",
});
