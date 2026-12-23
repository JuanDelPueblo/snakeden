/** Which tag of an image comes after another one. Every project names its versions in its own way. */

type Version = {
  /** What is before the first number, for example "v" or "release-". */
  start: string;
  /** The numbers with dots between them, for example 1.2.3. */
  core: bigint[];
  /** What follows, with a sign in the place of each number and of the id of a commit. */
  end: string;
  /** The numbers in it, for example of a build. */
  rest: bigint[];
  /**
   * What the image is built on, for example "pg16" in "0.8.1-pg16". With another one, the data of the app
   * may not open anymore.
   */
  base: string;
  /** The first number of a second version, for example 0 in "pg16-v0.3.0". */
  inner?: string;
};

/** A registry can answer with anything. This is all that Docker allows in a tag. */
export const isTag = (text: unknown): text is string =>
  typeof text === "string" && /^\w[\w.-]{0,127}$/.test(text);

/** Words before a number that only counts builds or tries. */
const counting =
  /^(ls|r|rev|build|patch|p|post|hotfix|stable|release|alpha|beta|rc|pre|preview|dev|a|b|)$/i;

const commit = /-[0-9a-f]{7,40}(?=-|$)/;

function readVersion(tag: string): Version | undefined {
  const [, start = "", core, end = ""] =
    /^(\D*)(\d+(?:\.\d+)*)(.*)$/.exec(tag) ?? [];
  if (core === undefined) return undefined;
  // One that has only digits looks like the number of a build, and then the version is just left out.
  const words = end.replace(commit, (id) => (/[a-f]/.test(id) ? "-@" : id));
  const first = [...words.matchAll(/([a-z]*)[-_.]?(\d+)[\d.]*/gi)] //
    .map(([, word = "", number]) => ({ word: word.toLowerCase(), number }));
  return {
    base: first
      .filter(({ word }) => word !== "v" && !counting.test(word))
      .map(({ word, number }) => word + number)
      .join(" "),
    inner: first.find(({ word }) => word === "v")?.number,
    start,
    core: core.split(".").map(BigInt),
    end: words.replace(/\d+/g, "#"),
    rest: (words.match(/\d+/g) ?? []).map(BigInt),
  };
}

function compareNumbers(a: bigint[], b: bigint[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const [one = 0n, other = 0n] = [a[i], b[i]];
    if (one !== other) return one < other ? -1 : 1;
  }
  return 0;
}

const compare = (a: Version, b: Version) =>
  compareNumbers(a.core, b.core) || compareNumbers(a.rest, b.rest);

/** For example "-rc.1" or "b2", which come before the version itself. */
const isTry = ({ end }: Version) =>
  /^[-._]?((alpha|beta|rc|pre|preview|dev)[-._]?#?|[ab]#)(\.#)*$/i.test(end);

/** Whether one could follow the other by its form. */
function isSameKind(now: Version, next: Version): boolean {
  if (now.start !== next.start || now.base !== next.base) return false;
  const isOut = isTry(now) && next.end === "";
  if (now.end !== next.end && !isOut) return false;
  // Many projects leave a zero at the end out. A single number is something else: it moves on.
  const [some, others] = [now.core.length, next.core.length];
  if (some !== others && (some < 2 || others < 2)) return false;
  // Some also publish what they build each day, such as "20261223.1", and a date is higher than any version.
  return `${next.core[0]}`.length - `${now.core[0]}`.length < 2;
}

const dayMs = 86_400_000;
/**
 * With a date and a commit, there is a version after each change, often several in a day. Once a week is
 * enough for these.
 */
function isTooSoon(now: Version, next: Version): boolean {
  const [from, to] = [now, next].map(({ core: [year, month, day], end }) =>
    end === "-@" && year! > 2000n && year! < 3000n && day !== undefined
      ? Date.UTC(Number(year), Number(month) - 1, Number(day))
      : undefined,
  );
  if (from === undefined || to === undefined) return false;
  return to - from < 7 * dayMs;
}

const isMajor = (now: Version, next: Version) =>
  now.core[0] !== next.core[0] || now.inner !== next.inner;

/**
 * The highest tag after `tag`, without and with a step to another first number. A tag that isn't a version
 * has none.
 */
export function newerTags(
  tag: string,
  all: string[],
): { next?: string; major?: string } {
  const now = readVersion(tag);
  if (!now) return {};
  const same = all.flatMap((name) => {
    const version = isTag(name) ? readVersion(name) : undefined;
    return version && isSameKind(now, version) ? [{ name, version }] : [];
  });
  /** Each core with a number less, which is what a tag such as "3.8" has next to "3.8.1". */
  const shorter = new Set(
    same.flatMap(({ version: { core } }) =>
      core.slice(0, -1).map((_, i) => core.slice(0, i + 1).join(".")),
    ),
  );
  const found = same
    .filter(({ version }) => {
      const isShorter = version.core.length < now.core.length;
      // It moves on with each version below it.
      if (isShorter && shorter.has(version.core.join("."))) return false;
      const step = compare(version, now);
      const isOut = version.end !== now.end;
      const isHigher =
        step > 0 || (isOut && compareNumbers(version.core, now.core) >= 0);
      return isHigher && !isTooSoon(now, version);
    })
    .sort(
      (a, b) =>
        compareNumbers(b.version.core, a.version.core) ||
        // The version itself comes after its tries.
        Number(isTry(a.version)) - Number(isTry(b.version)) ||
        compareNumbers(b.version.rest, a.version.rest) ||
        b.version.core.length - a.version.core.length,
    );
  const next = found.find(({ version }) => !isMajor(now, version))?.name;
  const major = found.find(({ version }) => isMajor(now, version))?.name;
  return { ...(next && { next }), ...(major && { major }) };
}

/** The numbers of the version in a tag. */
export const versionOf = (tag: string): bigint[] | undefined =>
  readVersion(tag)?.core;

/** The version in any text, such as the name of a release. */
export function versionIn(text: string): bigint[] | undefined {
  const [found] = /\d+(?:\.\d+)+/.exec(text) ?? /\d+/.exec(text) ?? [];
  return found?.split(".").map(BigInt);
}

export { compareNumbers as compareVersionNumbers };
