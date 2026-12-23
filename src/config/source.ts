/** Where the code of a project is, and which version of it counts. */
export type Source = {
  /** Its address without a password, for example "https://github.com/owner/project". */
  repo: string;
  /** The name of a branch, or `newestTag`. */
  ref: string;
};

/** No branch can be called this, because of the space. */
export const newestTag = "newest tag";

export const repoRule = {
  is: (repo: string) =>
    /^https:\/\/[a-z0-9.-]+(:\d{1,5})?(\/[\w.~-]+)+$/i.test(repo) &&
    !repo.split("/").some((part) => /^\.{1,2}$/.test(part)) &&
    repo.length <= 300,
  hint: 'Write its address without a password, such as "https://github.com/owner/project".',
};

export const refRule = {
  is: (ref: string) =>
    ref === newestTag ||
    (/^[A-Za-z0-9][\w./+-]*$/.test(ref) &&
      // What Git itself doesn't allow in a name.
      !/\.\.|\/\/|\/\.|\.lock(\/|$)|[/.]$/.test(ref) &&
      ref.length <= 200),
  hint: `Write the name of a branch, such as "main", or "${newestTag}".`,
};

/** Whether an image comes from the machine itself, and never from a registry. */
export const isLocalImage = (image: string): boolean =>
  image.startsWith("local/");

/** What a build is called among the automations of its app: "build", or "build.worker". */
export const buildIdOf = (image: string): string =>
  ["build", ...image.split("/").slice(2)].join(".");
export const isBuildId = (id: string): boolean => /^build(\.|$)/.test(id);

/**
 * What an automation with a command of its own is called among those of its app, for example
 * "run.clean-up". Its service can't be the name, because several can run in the same one.
 */
export const commandIdOf = (name: string): string => `run.${slugOf(name)}`;
export const isCommandId = (id: string): boolean => id.startsWith("run.");

/** A name in small letters and digits, for places where nothing else is allowed. */
export function slugOf(name: string): string {
  const slug = name
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, 50)
    .replace(/^-|-$/g, "");
  // Letters of other scripts are gone, and two names can differ only in those.
  const isWhole = !/[^\p{ASCII}\p{P}\p{S}\p{Z}\p{M}]/u.test(
    name.normalize("NFKD"),
  );
  if (isWhole && slug) return slug;
  return `${slug && `${slug}-`}${Bun.hash.crc32(name).toString(36)}`;
}

/** A version in numbers, or a date. Others, such as "v2.0-beta", are for people who want to try something. */
const versionTag = /^(v?\d+(\.\d+){0,3}|\d{4}-\d\d-\d\d)$/;
const numbersOf = (tag: string) =>
  (tag.match(/^v?([\d.-]*\d)/)?.[1] ?? "").split(/[.-]/).map(Number);

/** For a date, the first number says nothing about how large the step to another one is. */
export const isDateTag = (tag: string): boolean =>
  /^\d{4}-\d\d-\d\d$/.test(tag) || /^v?(19|20)\d{6}(\.\d+)*$/.test(tag);

function compareNumbers(one: number[], other: number[]): number {
  for (let i = 0; i < Math.max(one.length, other.length); i++) {
    const step = (one[i] ?? 0) - (other[i] ?? 0);
    if (step !== 0) return step;
  }
  return 0;
}

/** The highest version among the tags of a repo. The dates of tags say nothing about that. */
export function newestOf(tags: string[]): string | undefined {
  const versions = tags.filter((tag) => versionTag.test(tag));
  // Many projects also tag what they build each night. As a number, a date is higher than any version.
  const numbered = versions.filter((tag) => !isDateTag(tag));
  return (numbered.length > 0 ? numbered : versions).sort(
    (a, b) => compareNumbers(numbersOf(b), numbersOf(a)) || b.localeCompare(a),
  )[0];
}

/** Whether one of the versions that `newestOf` finds is higher than another tag. False when nobody can tell. */
export function isHigherTag(newest: string, other: string): boolean {
  const [, numbers, rest] =
    /^v?(\d{4}-\d\d-\d\d|\d+(?:\.\d+)*)(.*)$/.exec(other) ?? [];
  if (numbers === undefined) return false;
  const step = compareNumbers(numbersOf(newest), numbersOf(numbers));
  // "v2.0.0-beta" comes before "v2.0.0", and "v2.0.0+1" is the same.
  return step > 0 || (step === 0 && /^[-._]?[a-z\d]/i.test(rest!));
}

/** What the image of a commit is called. The date is for people, and the rest for Git. */
export const tagOf = (commit: string, date: Date): string =>
  `${date.toISOString().slice(0, 10).replaceAll("-", "")}-${commit.slice(0, 12)}`;

/** The commit that such a tag names, or that somebody has written there by hand. */
export const commitIn = (tag: string): string | undefined =>
  /^(?:\d{8}-)?([0-9a-f]{7,40})$/.exec(tag)?.[1];
