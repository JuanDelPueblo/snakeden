/** What is in an image, without times and without what differs each time that somebody builds it. */
export type ImageContents = {
  /** How a container starts from it, such as its command and its environment. */
  settings: string;
  /** What each file is and holds, by its path. */
  files: Map<string, string>;
  /** The versions of what its package manager has installed. */
  packages: Map<string, string>;
};

/**
 * Files that say something else after each build, although nothing in the image is new. Each rule names what
 * one program writes, and none a whole folder where others could keep something: a browser that Playwright
 * has downloaded is in `.cache` too. An update without anything new is annoying, and one that nobody hears of
 * can leave a hole open.
 */
const noise = [
  // What Docker itself puts into a container.
  /^(dev|proc|sys)\/|^\.dockerenv$|^etc\/(hosts|hostname|resolv\.conf|mtab)$/,
  // Journals of what was installed.
  /^var\/log\/(apt\/.*|(dpkg|alternatives|bootstrap|fontconfig|apk|pacman|hawkey|yum|dnf[\w.]*)\.log)$/,
  /^var\/log\/(lastlog|faillog|tallylog|btmp|wtmp)$/,
  // Lists of what could be installed, and what packages were made of. The files of packages count.
  /^var\/lib\/(apt\/lists|dnf|rpm|pacman)\/|^usr\/lib\/sysimage\/(rpm|libdnf5)\//,
  /^var\/cache\/(apt|debconf|dnf|libdnf5|yum|apk|pacman|fontconfig|ldconfig|man)\//,
  // Python writes the time of the file next to it into these.
  /(^|\/)__pycache__\/[^/]+\.pyc$/,
  /(^|\/)\.cache\/(pip|fontconfig|pnpm\/metadata[\w.-]*)\//,
  /(^|\/)\.npm\/(_logs|_cacache)\/|(^|\/)\.npm\/_update-notifier-last-checked$/,
  /^tmp\/(node-compile-cache|v8-compile-cache-\d+|hsperfdata_\w+)\//,
  /(^|\/)node_modules\/(\.modules\.yaml|\.pnpm-workspace-state(-v\d+)?\.json)$/,
  /(^|\/)pnpm\/(store\/v\d+\/(index\/|projects\/|index\.db)|pnpm-state\.json$)/,
  /(^|\/)extensions\/.*\/(gem_make\.out|mkmf\.log)$/,
  /(^|\/)\.?cargo\/\.global-cache$/,
  /^var\/lib\/dpkg\/[\w-]+-old$|^etc\/(passwd|group|shadow|gshadow|subuid|subgid)-$/,
  // Made at random for each machine.
  /^(etc|var\/lib\/dbus)\/machine-id$|^etc\/ssh\/ssh_host_/,
  /^etc\/ssl\/(private|certs)\/ssl-cert-snakeoil\.|^etc\/ssl\/certs\/java\/cacerts$/,
];
const isNoise = (path: string) => noise.some((rule) => rule.test(path));

const packageLists =
  /^var\/lib\/dpkg\/status(\.d\/[^/]+)?$|^(usr\/)?lib\/apk\/db\/installed$/;
const longestList = 64 * 1024 ** 2;

/** Reads the files of an image from a tar archive with all of them. */
export async function readContents(
  archive: AsyncIterable<Uint8Array>,
  settings: string,
): Promise<ImageContents> {
  const files = new Map<string, string>();
  const packages = new Map<string, string>();
  for await (const { path, about, content } of entriesOf(archive)) {
    const isShadow = path === "etc/shadow";
    const isList = packageLists.test(path);
    const hash = new Bun.CryptoHasher("sha256").update(about);
    const kept: Uint8Array[] = [];
    let size = 0;
    for await (const part of content) {
      size += part.length;
      if ((isShadow || isList) && size <= longestList) kept.push(part);
      if (!isShadow) hash.update(part);
    }
    if (isNoise(path)) continue;
    const text = new TextDecoder().decode(Buffer.concat(kept));
    if (isShadow) hash.update(withoutDays(text));
    if (isList) {
      for (const [name, version] of packagesIn(text)) {
        packages.set(name, version);
      }
    }
    files.set(path, hash.digest("base64").slice(0, 22));
  }
  return { settings, files, packages };
}

/** Each line has the day on which somebody has changed the password last. */
const withoutDays = (shadow: string) =>
  shadow.replace(/^([^:\n]*:[^:\n]*):[^:\n]*/gm, "$1:");

/** The lists of dpkg have "Package: name", and those of apk "P:name". */
function packagesIn(text: string): [string, string][] {
  return text.split(/\n\n+/).flatMap((about): [string, string][] => {
    const [, name] = /^(?:Package: |P:)(.+)$/m.exec(about) ?? [];
    const [, version] = /^(?:Version: |V:)(.+)$/m.exec(about) ?? [];
    return name && version ? [[name, version]] : [];
  });
}

/** What the second image has that the first one doesn't, in lines for a log. Empty when nothing is new. */
export function newsIn(before: ImageContents, after: ImageContents): string[] {
  const packages = differencesOf(before.packages, after.packages).map(
    ([name, old, now]) =>
      now === undefined
        ? `${name} is gone`
        : old === undefined
          ? `${name} ${now} is new`
          : `${name} ${old} is ${now} now`,
  );
  const files = differencesOf(before.files, after.files).map(
    ([path, old, now]) =>
      `/${path} is ${now === undefined ? "gone" : old === undefined ? "new" : "different"}`,
  );
  const isStartedInSameWay = before.settings === after.settings;
  return [
    ...shorten(packages, "packages"),
    ...(isStartedInSameWay ? [] : ["The settings of the image are different"]),
    ...shorten(files, "files"),
  ];
}

const mostLines = 25;
const shorten = (lines: string[], what: string) =>
  lines.length > mostLines
    ? [
        ...lines.slice(0, mostLines),
        `${lines.length - mostLines} more ${what} are different`,
      ]
    : lines;

function differencesOf(
  before: Map<string, string>,
  after: Map<string, string>,
) {
  const names = new Set([...before.keys(), ...after.keys()]);
  return [...names]
    .filter((name) => before.get(name) !== after.get(name))
    .sort()
    .map((name) => [name, before.get(name), after.get(name)] as const);
}

type Entry = {
  path: string;
  /** What it is and who may use it, without its times. */
  about: string;
  /** To be read to its end before the next entry. */
  content: AsyncIterable<Uint8Array>;
};

const block = 512;
const tooEarly = () => new Error("The archive of an image ends too early.");

async function* entriesOf(
  archive: AsyncIterable<Uint8Array>,
): AsyncGenerator<Entry> {
  const input = new Input(archive);
  /** What an entry of its own says about the next one, because it has no room in the header. */
  let more: Record<string, string> = {};
  for (;;) {
    const header = await input.take(block);
    // The end has two empty blocks.
    if (header.every((byte) => byte === 0)) return;
    const type = String.fromCharCode(header[156]!);
    const size = more.size ? Number(more.size) : numberIn(header, 124, 12);
    const padding = (block - (size % block)) % block;
    if (/[xgLK]/.test(type)) {
      const content = await input.take(size);
      await input.take(padding);
      if (type === "x") more = { ...more, ...recordsIn(content) };
      else if (type !== "g") {
        const text = new TextDecoder().decode(content).replace(/\0.*$/s, "");
        more[type === "L" ? "path" : "linkpath"] = text;
      }
      continue;
    }
    // GNU has other things in the place of the prefix.
    const isPosix = textIn(header, 257, 6) === "ustar";
    const prefix = isPosix ? textIn(header, 345, 155) : "";
    const name = [prefix, textIn(header, 0, 100)].filter(Boolean).join("/");
    const path = (more.path ?? name)
      .replace(/^(\.?\/)+/, "")
      .replace(/\/$/, "");
    const isDevice = type === "3" || type === "4";
    const about = JSON.stringify([
      type === "\0" ? "0" : type,
      numberIn(header, 100, 8) & 0o7777,
      more.uid ?? String(numberIn(header, 108, 8)),
      more.gid ?? String(numberIn(header, 116, 8)),
      more.linkpath ?? textIn(header, 157, 100),
      ...(isDevice ? [numberIn(header, 329, 8), numberIn(header, 337, 8)] : []),
      // Rights that a program has although nobody else does.
      ...Object.entries(more).filter(([key]) => key.startsWith(attribute)),
    ]);
    more = {};
    let left = size;
    const content = (async function* () {
      while (left > 0) {
        const part = await input.next(left);
        left -= part.length;
        yield part;
      }
    })();
    yield { path, about, content };
    await input.take(padding);
  }
}

const textIn = (header: Uint8Array, at: number, length: number) =>
  new TextDecoder()
    .decode(header.subarray(at, at + length))
    .replace(/\0.*$/s, "");

/** In octal digits, or in bytes when it's too large for that. */
function numberIn(header: Uint8Array, at: number, length: number): number {
  const bytes = header.subarray(at, at + length);
  if (bytes[0]! & 0x80) {
    return bytes
      .subarray(1)
      .reduce((sum, byte) => sum * 256 + byte, bytes[0]! & 0x7f);
  }
  return Number.parseInt(textIn(header, at, length).trim() || "0", 8);
}

const attribute = "SCHILY.xattr.";

/** Such as "18 path=some/file\n", where the number is the length of the whole record. */
function recordsIn(content: Uint8Array): Record<string, string> {
  const records: Record<string, string> = {};
  for (let at = 0; at < content.length;) {
    const space = content.indexOf(0x20, at);
    const length = Number(
      new TextDecoder().decode(content.subarray(at, space)),
    );
    if (space < 0 || !(length > 0)) throw tooEarly();
    const record = content.subarray(space + 1, at + length - 1);
    const equals = record.indexOf(0x3d);
    const key = new TextDecoder().decode(record.subarray(0, equals));
    const value = Buffer.from(record.subarray(equals + 1));
    // An attribute isn't always a text.
    records[key] = value.toString(key.startsWith(attribute) ? "hex" : "utf8");
    at += length;
  }
  return records;
}

/** Bytes that arrive in pieces of any size. */
class Input {
  private readonly pieces: AsyncIterator<Uint8Array>;
  private rest: Uint8Array = new Uint8Array();

  constructor(archive: AsyncIterable<Uint8Array>) {
    this.pieces = archive[Symbol.asyncIterator]();
  }

  /** Some bytes, but not more than `most`. */
  async next(most: number): Promise<Uint8Array> {
    while (this.rest.length === 0) {
      const { done, value } = await this.pieces.next();
      if (done) throw tooEarly();
      this.rest = value;
    }
    const part = this.rest.subarray(0, most);
    this.rest = this.rest.subarray(part.length);
    return part;
  }

  async take(count: number): Promise<Uint8Array> {
    const parts: Uint8Array[] = [];
    for (let left = count; left > 0;) {
      const part = await this.next(left);
      parts.push(part);
      left -= part.length;
    }
    return parts.length === 1 ? parts[0]! : Buffer.concat(parts);
  }
}
