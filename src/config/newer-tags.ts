/**
 * Which tag of an image comes after another one. Every project names its versions in its own way, and an
 * app may install what this finds without asking. So a tag only counts as the next one when all of it is
 * understood. Anything else is for a person to decide, or left out when even the order isn't clear.
 */

type Version = {
  /** What is before the version, for example "v", "release-" or "arm64v8-". */
  start: string;
  /** How a date is written, or empty for a version in numbers. */
  date: string;
  /** The numbers with dots between them, for example 1.2.3. For a date, that and the time. */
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
  /** Numbers without a word, which can be the number of a build, or the version of something below. */
  bare: string;
  /** The first number of a second version, for example 1 in "4.6.7_v1.2.19". */
  inner?: string;
  /** For example "04", which only versions with a year have. */
  hasZeros: boolean;
};

/** A registry can answer with anything. This is all that Docker allows in a tag. */
export const isTag = (text: unknown): text is string =>
  typeof text === "string" && /^\w[\w.-]{0,127}$/.test(text);

/** Words before a number that only counts builds or tries. */
const counting =
  /^(ls|r|rev|build|patch|p|post|hotfix|stable|release|alpha|beta|rc|pre|preview|dev|a|b)$/i;
/** The id of a commit. Some have no letter, and those only count behind a version. */
const commit =
  /(?<=^|[-_.])(?=\d*[a-f])(?=[a-f]*\d)[0-9a-f]{7,40}(?=[-_.]|$)|(?<=\d[-_])(?!20\d\d(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01]))\d{7,40}(?=[-_.]|$)/gi;
/** For example "arm64v8-" or "pg16-". A version has more numbers, or only a letter in front. */
const variant = /^([a-z]+)\d+(\.\d+)?(?!\.?\d)[a-z\d]*([-_]|$)/i;

const month = "(?:0[1-9]|1[0-2])";
const day = "(?:0[1-9]|[12]\\d|3[01])";
const dates = [
  new RegExp(`^20\\d\\d-${month}-${day}(?!\\d)`),
  new RegExp(`^20\\d\\d${month}${day}(?:\\d\\d){0,3}(?!\\d)`),
  new RegExp(`^[12]\\d${month}${day}(?!\\d)`),
];
const time = /^[T_-](?:[01]\d|2[0-3])-?[0-5]\d-?[0-5]\dZ?(?!\d)/;

function readDate(text: string) {
  const [date] = dates.flatMap((one) => one.exec(text)?.[0] ?? []);
  if (date === undefined) return undefined;
  const [at = ""] = time.exec(text.slice(date.length)) ?? [];
  const [more] = /^(\.\d+)*/.exec(text.slice(date.length + at.length))!;
  const digits = [date, at].map((part) => part.replace(/\D/g, ""));
  return {
    length: date.length + at.length + more.length,
    date: (date + at).replace(/\d/g, "#"),
    core: [...digits, ...more.split(".")].filter(Boolean).map(BigInt),
  };
}

function readVersion(tag: string): Version | undefined {
  let left = tag.replace(commit, "@");
  let start = "";
  for (;;) {
    const [own, word = ""] = variant.exec(left) ?? [];
    if (own === undefined || word === "v" || counting.test(word)) break;
    start += own;
    left = left.slice(own.length);
  }
  const [words] = /^\D*/.exec(left)!;
  start += words;
  left = left.slice(words.length);
  const [numbers] = /^\d+(?:\.\d+)*/.exec(left) ?? [];
  if (numbers === undefined) return undefined;
  const found = readDate(left) ?? {
    ...{ length: numbers.length, date: "" },
    core: numbers.split(".").map(BigInt),
  };
  // Too long for a version. This is the time in seconds, or the id of a commit without letters.
  if (!found.date && /^\d{7}/.test(numbers)) return undefined;
  const end = left.slice(found.length);
  const parts = [...end.matchAll(/([a-z]*)[-_.]?(\d+(?:\.\d+)*)/gi)] //
    .map(([, word = "", number = ""]) => ({
      ...{ word: word.toLowerCase(), number },
    }));
  return {
    ...{ start, date: found.date, core: found.core },
    end: end.replace(/\d+/g, "#"),
    rest: (end.match(/\d+/g) ?? []).map(BigInt),
    base: parts
      .filter(({ word }) => word && word !== "v" && !counting.test(word))
      .map(({ word, number }) => word + number)
      .join(" "),
    bare: parts.flatMap(({ word, number }) => (word ? [] : number)).join(" "),
    inner: parts
      .find(({ word }) => word === "v")
      ?.number.split(".")
      .at(0),
    hasZeros: !found.date && /(^|\.)0\d/.test(numbers),
  };
}

function compareNumbers(a: bigint[], b: bigint[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const [one = 0n, other = 0n] = [a[i], b[i]];
    if (one !== other) return one < other ? -1 : 1;
  }
  return 0;
}

/** For example "-rc.1" or "b2", which come before the version itself. */
const isTry = ({ end }: Version) =>
  /^[-._]?((alpha|beta|rc|pre|preview|dev)[-._]?#?|[ab]#)(\.#)*$/i.test(end);

/** For example 2026 of "2026.12.1". Nobody has a version from the future, apart from the turn of a year. */
const hasYear = ({ date, core: [first = 0n] }: Version) =>
  !date && first >= 2010n && first <= BigInt(new Date().getFullYear() + 1);
const hasMonth = (version: Version) =>
  hasYear(version) && version.core[1]! >= 1n && version.core[1]! <= 12n;

/** Whether the words are the same, and the numbers are of the same sort. */
function isSameKind(now: Version, next: Version): boolean {
  if (now.start !== next.start || now.date !== next.date) return false;
  // Two proposals of a change have nothing to do with each other.
  if (/(^|[-_.])(pr|pull|mr)[-_]?$/i.test(now.start)) return false;
  const isOut = isTry(now) && next.end === "";
  if (now.end !== next.end && !isOut) return false;
  if (now.date) return true;
  // For example 20.04.1 or 2026.12 next to 4.6.7, which are left from another way to count.
  if (hasYear(now) !== hasYear(next)) return false;
  if (next.hasZeros && !hasYear(now) && !now.hasZeros) return false;
  // A single number moves on with each version below it.
  const [some, others] = [now.core.length, next.core.length];
  return some === others || (some > 1 && others > 1);
}

/** "alpine3" of "alpine3.20". Each word of the base has its own number. */
const firstsOf = ({ base }: Version) => base.replace(/\.[\d.]+/g, "");

const dayMs = 86_400_000;
/**
 * With a date and a commit, there is a version after each change, often several in a day. Once a week is
 * enough for these.
 */
function isTooSoon(now: Version, next: Version): boolean {
  const [from, to] = [now, next].map((version) => {
    const [year, month, day] = version.core;
    return version.end === "-@" && hasYear(version) && day !== undefined
      ? Date.UTC(Number(year), Number(month) - 1, Number(day))
      : undefined;
  });
  if (from === undefined || to === undefined) return false;
  return to - from < 7 * dayMs;
}

/**
 * Their second number names a series too. The data of a database doesn't go back from one to the one before,
 * and a program can need changes for another one of its language.
 */
const withSeries =
  /(^|\/)(mysql|mariadb|mongo|mongodb|percona|cassandra|scylla|clickhouse|cockroach|python|python3|pypy|php|ruby|jruby|golang|elixir|erlang|perl)(-[\w.-]+)?$/;

/**
 * Old tags can have a high number that comes from somewhere else, such as 14.3.9 next to 4.6.7 and 5.3.1. A
 * project leaves out one number at most, or it begins to count in years, such as 26.4.
 */
function connectedTo(first: bigint, all: bigint[]) {
  let last = first;
  for (const next of all.toSorted((a, b) => (a < b ? -1 : 1))) {
    if (next - last <= 2n || (next > 20n && next < 40n)) last = next;
  }
  return (one: bigint) => one <= last;
}

export type NewerTags = {
  /** The highest one that is surely only a small step. */
  next?: string;
  /** One after that within the same major version, whose name doesn't tell enough. */
  unsure?: string;
  /** The highest one of the major version that comes next. Many projects don't let anybody leave one out. */
  major?: string;
  /** The highest one of all, when there are more major versions after that. */
  highest?: string;
};

/** What comes after `tag`. A tag that isn't a version has nothing. */
export function newerTags(
  tag: string,
  all: string[],
  /** The name of the image. */
  image = "",
): NewerTags {
  const now = readVersion(tag);
  if (!now) return {};
  const same = all.flatMap((name) => {
    const version = isTag(name) ? readVersion(name) : undefined;
    return version && isSameKind(now, version) ? [{ name, version }] : [];
  });
  const coreOf = ({ core }: Version) => core.join(".");
  /** Each core with a number less, which is what a tag such as "3.8" has next to "3.8.1". */
  const moving = new Set(
    same.flatMap(({ version: { core } }) =>
      core.slice(0, -1).map((_, i) => core.slice(0, i + 1).join(".")),
    ),
  );
  /** Builds begin with 0 or 1. Others, such as the 18, 20 and 22 of Node.js, are what is below. */
  const counted = new Set(
    [now, ...same.map(({ version }) => version)].flatMap((version) =>
      /^[01](\.|$)/.test(version.bare) ? coreOf(version) : [],
    ),
  );
  const isOnSameBase = (version: Version) =>
    version.base === now.base &&
    (version.bare === now.bare || counted.has(coreOf(version)));
  /** The versions that are there for what `tag` is built on. */
  const onSameBase = new Set(
    same.flatMap(({ version }) =>
      isOnSameBase(version) ? coreOf(version) : [],
    ),
  );
  onSameBase.add(coreOf(now));
  /** Such as "b4719". There is no version behind it, so nothing tells how large a step is. */
  const isBuild =
    now.core.length === 1 &&
    counting.test(/[a-z]*(?=[-_.]?$)/i.exec(now.start)![0]);
  /** What stays the same within a major version. A year says nothing about that, and neither does a date. */
  const seriesIn = (version: Version): bigint[] =>
    version.date || isBuild || hasMonth(version)
      ? []
      : version.core.slice(0, withSeries.test(image) ? 2 : 1);
  const seriesOf = (version: Version) => seriesIn(version).join(".");
  const isInSeries = (version: Version) => seriesOf(version) === seriesOf(now);
  const isAsLong = ({ core }: Version) => core.length === now.core.length;
  /**
   * Whether `tag` itself moves on, such as "3.8". Some projects leave a zero out instead, and then there are
   * others of this length with nothing below them.
   */
  const isMoving =
    moving.has(coreOf(now)) &&
    !same.some(
      ({ version }) =>
        isInSeries(version) &&
        isAsLong(version) &&
        !moving.has(coreOf(version)),
    );
  const lengthOf = (version: Version) =>
    `${seriesOf(version)} ${version.core.length}`;
  const inSeries = (version: Version) =>
    `${seriesOf(now)} ${version.core.length}`;
  /**
   * How long the versions of each series are, apart from tags that move on. Another series only shows that
   * by a first version, such as "12.0". A single "5.14" is left from something else.
   */
  const lengths = new Set(
    same.flatMap(({ version }) =>
      !moving.has(coreOf(version)) &&
      (isInSeries(version) || version.core.at(-1) === 0n)
        ? lengthOf(version)
        : [],
    ),
  );

  const isNewer = (version: Version): boolean => {
    const core = coreOf(version);
    if (!isAsLong(version)) {
      if (isMoving) return false;
      if (version.core.length < now.core.length && moving.has(core)) {
        return false;
      }
      const isUsual =
        lengths.has(inSeries(version)) || lengths.has(lengthOf(version));
      if (!isInSeries(version) && !isUsual) return false;
    }
    // The same version for something else below it is no step at all.
    if (!isOnSameBase(version) && onSameBase.has(core)) return false;
    const step = compareNumbers(version.core, now.core);
    if (step !== 0) return step > 0 && !isTooSoon(now, version);
    if (version.end !== now.end) return true;
    return compareNumbers(version.rest, now.rest) > 0;
  };
  const isOnSameKindOfBase = (version: Version) =>
    version.inner === now.inner && firstsOf(version) === firstsOf(now);
  const isMajor = (version: Version) =>
    !isInSeries(version) || !isOnSameKindOfBase(version);
  const isSure = (version: Version) =>
    !isBuild &&
    isAsLong(version) &&
    isOnSameBase(version) &&
    version.end === now.end;
  /** The nearest one comes first, such as "pg17" before "pg18" after "pg16". */
  const compareBases = (a: Version, b: Version) => {
    if (isOnSameBase(a) && isOnSameBase(b)) return 0;
    const [own, one, other] = [now, a, b].map(({ base, bare }) =>
      (`${base} ${bare}`.match(/\d+/g) ?? []).map(BigInt),
    );
    const isLower = (some: bigint[]) => Number(compareNumbers(some, own!) < 0);
    return isLower(one!) - isLower(other!) || compareNumbers(one!, other!);
  };

  const found = same
    .filter(({ version }) => isNewer(version))
    .sort(
      ({ version: a }, { version: b }) =>
        compareNumbers(b.core, a.core) ||
        // The version itself comes after its tries.
        Number(isTry(a)) - Number(isTry(b)) ||
        compareBases(a, b) ||
        compareNumbers(b.rest, a.rest) ||
        b.core.length - a.core.length,
    );
  const small = found.filter(({ version }) => !isMajor(version));
  const next = small.find(({ version }) => isSure(version))?.name;
  // Only one that is higher than what is sure.
  const unsure = small[0]?.name;
  const majors = found.filter(({ version }) => isMajor(version));
  const isConnected =
    now.core.length === 1
      ? // The number of a build goes up in any step.
        () => true
      : connectedTo(
          now.core[0]!,
          majors.map(({ version }) => version.core[0]!),
        );
  const good = majors.filter(({ version }) => isConnected(version.core[0]!));
  // From MySQL 8.0, the way goes to 8.4, and from there to 9. The series between them have ended long ago.
  const compareFirsts = (a: Version, b: Version) =>
    compareNumbers(seriesIn(a).slice(0, 1), seriesIn(b).slice(0, 1));
  const onOwn = good.filter(({ version }) => isOnSameKindOfBase(version));
  const nearest = (onOwn.length > 0 ? onOwn : good).toSorted(
    ({ version: a }, { version: b }) =>
      compareFirsts(a, b) || Number(isAsLong(b)) - Number(isAsLong(a)),
  );
  const [major] = nearest;
  const [top] = good;
  const hasMore = major && top && compareFirsts(top.version, major.version) > 0;
  return {
    ...(next && { next }),
    ...(unsure && unsure !== next && { unsure }),
    ...(major && { major: major.name }),
    ...(hasMore && { highest: top.name }),
  };
}

/** The numbers of the version in a tag. Undefined for a date and for a tag that isn't a version. */
export function versionOf(tag: string): bigint[] | undefined {
  const { date, core } = readVersion(tag) ?? {};
  return date ? undefined : core;
}

/** The version in any text, such as the name of a release. */
export function versionIn(text: string): bigint[] | undefined {
  const [found] = /\d+(?:\.\d+)+/.exec(text) ?? /\d+/.exec(text) ?? [];
  return found?.split(".").map(BigInt);
}

export { compareNumbers as compareVersionNumbers };
