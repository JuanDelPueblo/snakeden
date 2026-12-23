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

/** A version in numbers. Others, such as "v2.0-beta", are for people who want to try something. */
const versionTag = /^v?\d+(\.\d+){0,3}$/;

/** The highest version among the tags of a repo. The dates of tags say nothing about that. */
export function newestOf(tags: string[]): string | undefined {
  const numbersOf = (tag: string) =>
    tag.replace(/^v/, "").split(".").map(Number);
  return tags
    .filter((tag) => versionTag.test(tag))
    .sort((a, b) => {
      const [one, other] = [numbersOf(a), numbersOf(b)];
      for (let i = 0; i < 4; i++) {
        const step = (other[i] ?? 0) - (one[i] ?? 0);
        if (step !== 0) return step;
      }
      return b.localeCompare(a);
    })[0];
}

/** What the image of a commit is called. The date is for people, and the rest for Git. */
export const tagOf = (commit: string, date: Date): string =>
  `${date.toISOString().slice(0, 10).replaceAll("-", "")}-${commit.slice(0, 12)}`;

/** The commit that such a tag names, or that somebody has written there by hand. */
export const commitIn = (tag: string): string | undefined =>
  /^(?:\d{8}-)?([0-9a-f]{7,40})$/.exec(tag)?.[1];
