/**
 * Which tag of an image comes after another one. Every project names its versions in its own way, so a tag
 * only counts as a small step when all of it is understood. Anything else is for a person to decide, or left
 * out when even the order isn't clear. A name alone never decides what is installed without asking: see
 * `src/agent/apps/version-proof.ts`.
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
  /** How long the version is as it is written. */
  length: number;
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
/** Another kind of processor is never the next version, so its numbers don't count as such. */
const processor =
  /(?<=^|[-_.])(amd64|x86[-_]64|i?386|aarch64|arm64|arm64v8|arm32v[5-7]|armv?[5-8](hf|l)?|ppc64(le|el)?|s390x|riscv64|mips64(le)?)(?=[-_.]|$)/gi;
/** Real tags have fewer. Many numbers take long to compare, and an answer can hold anything. */
const mostNumbers = 8;
/** For example "pg16-". A version has more numbers, or only a letter in front. */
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
  let left = tag
    .replace(processor, (name) =>
      name.replace(/\d/g, (digit) => "ABCDEFGHIJ"[Number(digit)]!),
    )
    .replace(commit, "@");
  const all = left.match(/\d+/g) ?? [];
  if (all.length > mostNumbers || all.some(({ length }) => length > 14)) {
    return undefined;
  }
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
    ...{ length: found.length, end: end.replace(/\d+/g, "#") },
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

/** For example "-rc.1" or "b2", which come before the version itself, and "-rc.1" of "-rc.1-alpine". */
const tryPart =
  /^[-._]?((alpha|beta|rc|pre|preview|dev)[-._]?#?|[ab]#)(\.#)*(?=[-_.]|$)/i;
const isTry = ({ end }: Version) => tryPart.test(end);

/** For example 2026 of "2026.12.1". Nobody has a version from the future, apart from the turn of a year. */
const hasYear = ({ date, core: [first = 0n] }: Version) =>
  !date && first >= 2010n && first <= BigInt(new Date().getFullYear() + 1);
const hasMonth = (version: Version) =>
  hasYear(version) && version.core[1]! >= 1n && version.core[1]! <= 12n;

const isDay = (number: bigint) => /^20\d{6}$/.test(`${number}`);
/** Whether each number can come from counting on. A date or a very long one is something else. */
const countsOn = (now: Version, next: Version) =>
  now.core.every((number, i) => {
    const other = next.core[i];
    if (i === 0 || other === undefined) return true;
    const more = `${other}`.length - `${number}`.length;
    return isDay(number) === isDay(other) && more < 4;
  });

/** Whether the words are the same, and the numbers are of the same sort. */
function isSameKind(now: Version, next: Version): boolean {
  if (now.start !== next.start || now.date !== next.date) return false;
  // Two proposals of a change have nothing to do with each other.
  if (/(^|[-_.])(pr|pull|mr)[-_]?$/i.test(now.start)) return false;
  const isOut = isTry(now) && next.end === now.end.replace(tryPart, "");
  if (now.end !== next.end && !isOut) return false;
  if (now.date) return true;
  if (!countsOn(now, next)) return false;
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

/** What people write behind the name of a program for another package of the same one. */
const packages =
  "server|community|community-server|enterprise|enterprise-server|ce|ee|unprivileged|alpine|slim|fpm|cli|apache|distribution|cluster|xtradb-cluster|galera|stack|stack-server|sentinel|repmgr|management|bundle";
/** Only these programs themselves. Many others only begin like one, such as "nginx-proxy-manager". */
const named = (...names: string[]) =>
  new RegExp(`(^|/)(${names.join("|")})(-(${packages}))?$`);
/**
 * Their second number names a series too. The data of a database doesn't go back from one to the one before,
 * a program can need changes for another one of its language, and some projects have a stable and a new series
 * next to each other.
 */
const withSeries = named(
  ...["mysql", "mariadb", "mongo", "mongodb", "percona", "cassandra", "scylla"],
  ...["clickhouse", "cockroach", "arangodb", "redis", "valkey", "neo4j"],
  ...["etcd", "pgvecto-rs", "vectorchord", "vchord-postgres", "rabbitmq"],
  // Their data only opens with the version that has written it, or with the one after it.
  ...["meilisearch", "qdrant"],
  ...["python", "python3", "pypy", "php", "ruby", "jruby", "golang", "elixir"],
  ...["erlang", "perl", "nginx", "haproxy", "gitlab"],
);
/** Until 9.6, their second number did that. */
const postgres = named("postgres", "postgresql", "postgis");
/** GitLab has versions that nobody may leave out, and nothing tells which ones. */
export const needsEachStep = (image: string): boolean =>
  named("gitlab").test(image);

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
  /** The highest one with only another number after the second. */
  next?: string;
  /** The highest one with another second number, or for a date, with another date. */
  minor?: string;
  /** One after that within the same major version, whose name doesn't tell enough. */
  unsure?: string;
  /** The highest one of the major version that comes next. Many projects don't let anybody leave one out. */
  major?: string;
  /** The highest one of all, when there are more major versions after that. */
  highest?: string;
};

type Named = { name: string; core: bigint[] };
/**
 * In the order in which to ask about them: the highest one, then the first of each other series below it, and
 * then the rest. A beta can have many versions above the one that people should use.
 */
function inTurn(all: Named[]): string[] {
  const series = Map.groupBy(all, ({ core }) => core.slice(0, 2).join("."));
  const first = [...series.values()].slice(0, 8).map(([one]) => one!.name);
  return [...new Set([...first, ...all.map(({ name }) => name)])];
}

/** What comes after `tag`. A tag that isn't a version has nothing. */
export const newerTags = (
  tag: string,
  all: string[],
  /** The name of the image. */
  image = "",
): NewerTags => stepsAfter(tag, all, image).newer;

/** The same, with all that `minor` is the highest one of, as in `inTurn`. */
export function stepsAfter(
  tag: string,
  all: string[],
  image = "",
): { newer: NewerTags; minors: string[] } {
  const now = readVersion(tag);
  if (!now) return { newer: {}, minors: [] };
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
  const numbersOf = ({ bare }: Version) => bare.split(/[ .]/).map(Number);
  const builds = new Set(
    same.map(({ version }) => `${coreOf(version)} ${numbersOf(version)}`),
  );
  /**
   * Builds are counted from 0 or 1, one after the other. Others, such as the 18, 20 and 22 of Node.js, are
   * what is below.
   */
  const isCounted = (version: Version) => {
    const numbers = numbersOf(version);
    return numbers.every(
      (number, i) =>
        number < 2 ||
        builds.has(`${coreOf(version)} ${numbers.with(i, number - 1)}`),
    );
  };
  /** Versions that have a first build. Some of those after it can be gone. */
  const withBuilds = new Set(
    same.flatMap(({ version }) =>
      version.bare && numbersOf(version).every((number) => number < 2)
        ? coreOf(version)
        : [],
    ),
  );
  const isOnSameBase = (version: Version) =>
    version.base === now.base &&
    (version.bare === now.bare || (isCounted(version) && isCounted(now)));
  /** The versions that are there for what `tag` is built on. */
  const onSameBase = new Set(
    same.flatMap(({ version }) =>
      isOnSameBase(version) ? coreOf(version) : [],
    ),
  );
  onSameBase.add(coreOf(now));
  /** Such as "b4719". There is no version behind it, so nothing tells how large a step is. */
  const isBuild =
    !now.date &&
    now.core.length === 1 &&
    counting.test(/[a-z]*(?=[-_.]?$)/i.exec(now.start)![0]);
  /** What stays the same within a major version. A year says nothing about that, and neither does a date. */
  const seriesIn = (version: Version): bigint[] => {
    const { date, core } = version;
    if (date || isBuild) return [];
    if (withSeries.test(image)) return core.slice(0, 2);
    if (postgres.test(image) && core[0]! < 10n) return core.slice(0, 2);
    return hasMonth(version) ? [] : core.slice(0, 1);
  };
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
    if (
      !isOnSameBase(version) &&
      onSameBase.has(core) &&
      !(version.base === now.base && withBuilds.has(core))
    ) {
      return false;
    }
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
    !needsEachStep(image) &&
    isAsLong(version) &&
    isOnSameBase(version) &&
    version.end === now.end &&
    // Before 1.0, the second number often changes as much as the first one does later.
    (now.date !== "" ||
      now.core[0] !== 0n ||
      version.core[1] === now.core[1]) &&
    (!isTry(now) || coreOf(version) === coreOf(now));
  /** The first two numbers, or a whole date. */
  const isSmall = ({ core, date }: Version) =>
    compareNumbers(
      core.slice(0, date ? 1 : 2),
      now.core.slice(0, date ? 1 : 2),
    ) === 0;
  /** The nearest one comes first, such as "pg17" before "pg18" after "pg16". */
  const compareBases = (a: Version, b: Version) => {
    if (isOnSameBase(a) && isOnSameBase(b)) return 0;
    // These are builds, so a higher one is newer.
    if (a.base === b.base && withBuilds.has(coreOf(a))) return 0;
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
  const sure = small.filter(({ version }) => isSure(version));
  const next = sure.find(({ version }) => isSmall(version))?.name;
  const minor = sure[0]?.name;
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
    newer: {
      ...(next && { next }),
      ...(minor && minor !== next && { minor }),
      ...(unsure && unsure !== minor && { unsure }),
      ...(major && { major: major.name }),
      ...(hasMore && { highest: top.name }),
    },
    minors: inTurn(
      sure.flatMap(({ name, version }) =>
        isSmall(version) ? [] : [{ name, core: version.core }],
      ),
    ),
  };
}

/** How much a tag leaves open, when it leads to one version after the other. Undefined for a whole version. */
export function floats(
  tag: string,
  all: string[],
  image = "",
): "all" | "minor" | "small" | undefined {
  const now = readVersion(tag);
  if (!now) return "all";
  const { core, date, start } = now;
  if (date || counting.test(/[a-z]*(?=[-_.]?$)/i.exec(start)![0])) {
    return undefined;
  }
  if (core.length === 1) {
    return withSeries.test(image) || core[0] === 0n ? "all" : "minor";
  }
  const others = all.flatMap((name) => {
    const version = isTag(name) ? readVersion(name) : undefined;
    return version && isSameKind(now, version) ? [version] : [];
  });
  const hasMore = ({ core }: Version) =>
    others.some(
      (one) =>
        one.core.length > core.length &&
        compareNumbers(one.core.slice(0, core.length), core) === 0,
    );
  // As in `newerTags`: others of this length and with the same first number are versions of their own.
  const areVersions = others.some(
    (one) =>
      one.core.length === core.length &&
      one.core[0] === core[0] &&
      !hasMore(one),
  );
  return hasMore(now) && !areVersions ? "small" : undefined;
}

/**
 * The tags that a project moves to the version of now when it means everybody. They have the same words as
 * `tag`, such as "latest-alpine" and "3-alpine" for "3.1.4-alpine".
 */
export function currentTags(tag: string): string[] {
  const version = readVersion(tag);
  if (!version) return [];
  const { date, core } = version;
  const start = tag.slice(0, version.start.length);
  const suffix = tag.slice(version.start.length + version.length);
  const words = start.replace(/[-_.]?v?$/, "");
  const own = suffix.replace(/^[-_.]/, "");
  const first = core.length > 1 && core[0]! > 0n && !date;
  const names = ["latest", "stable", "release"].flatMap((name) => [
    name,
    `${name}${suffix}`,
    `${words}-${name}${suffix}`,
  ]);
  return [
    ...new Set([
      ...names,
      ...[words, own],
      ...(first ? [`${start}${core[0]}${suffix}`] : []),
    ]),
  ].filter((name) => isTag(name) && name !== tag);
}

/**
 * The versions that a tag such as "latest", "alpine" or "18-alpine" can lead to, as in `inTurn`, and the most
 * exact ones first. They have the same words.
 */
export function versionsBehind(tag: string, all: string[]): string[] {
  const own = readVersion(tag);
  const core = own?.core ?? [];
  /** What can be before and behind the version. */
  const words = (): [string, string][] => {
    if (own) {
      const [start, length] = [own.start.length, own.length];
      return [[tag.slice(0, start), tag.slice(start + length)]];
    }
    const [, suffix] =
      /^(?:latest|stable|release|current|main|master)(-.*|)$/i.exec(tag) ?? [];
    const behind = suffix ?? `-${tag}`;
    return [
      ["", behind],
      ["v", behind],
      [`${tag}-`, ""],
      [`${tag}-v`, ""],
    ];
  };
  const kinds = new Set(words().map(([start, end]) => `${start} ${end}`));
  const found = all
    .flatMap((name) => {
      const version = isTag(name) ? readVersion(name) : undefined;
      if (!version || version.date || isTry(version)) return [];
      const start = name.slice(0, version.start.length);
      const end = name.slice(version.start.length + version.length);
      const isBehind =
        kinds.has(`${start} ${end}`) &&
        version.core.length > Math.max(core.length, 1) &&
        core.every((number, i) => number === version.core[i]);
      return isBehind ? [{ name, core: version.core }] : [];
    })
    .sort(
      (a, b) => compareNumbers(b.core, a.core) || b.core.length - a.core.length,
    );
  return inTurn(found);
}

/** All tags that only have another commit in them. A project can have several versions of one day. */
export function siblingsOf(tag: string, all: string[]): string[] {
  const own = tag.replace(commit, "@");
  if (own === tag) return [tag];
  return all.filter((one) => isTag(one) && one.replace(commit, "@") === own);
}

/** Whether it has three numbers and nothing else, apart from a "v". */
export const isPlain = (tag: string): boolean =>
  /^v?\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(tag);
/** Before 1.0. */
export const isEarly = (tag: string): boolean => {
  const { core, date } = readVersion(tag) ?? {};
  return !date && core?.[0] === 0n;
};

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
