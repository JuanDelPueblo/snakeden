import {
  compareVersionNumbers,
  versionIn,
  versionOf,
} from "../../config/newer-tags.ts";
import type { Release } from "./api.ts";

const entities: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  "#39": "'",
  nbsp: " ",
};

/** Somebody who was away for a year reads the newest ones, and finds the others on the page. */
const mostReleases = 10;
const longestText = 50_000;

/** "owner/name" of a repo on GitHub, from any address in it. */
export function repoOf(page: string): string | undefined {
  const { hostname, pathname } = URL.parse(page) ?? {};
  if (hostname !== "github.com") return undefined;
  const [, repo] =
    /^\/([\w-]+\/[\w.-]+?)(?:\.git)?(?:\/|$)/.exec(pathname ?? "") ?? [];
  return repo;
}

/**
 * What the releases after `from` up to `to` say, the newest first. The result is only ever shown as text,
 * so a tag that slips through does no harm.
 */
export function describeReleases(
  releases: Release[],
  from: string,
  to: string,
): { notes?: string; url?: string } {
  const [old, next] = [versionOf(from), versionOf(to)];
  const seen = new Set<string>();
  const isLong = old && next && next.length > 1;
  const wanted = releases
    .flatMap((release) => {
      const { tag_name: name, draft, prerelease } = release;
      if (draft) return [];
      // A date, or one number alone as in "22-alpine3.20", says too little to look for others.
      if (!isLong) {
        const isTo = name.replace(/^v/, "") === to;
        return isTo ? [{ release, version: [], isTo }] : [];
      }
      const version = versionIn(name);
      if (!version) return [];
      const isTo = compareVersionNumbers(version, next) === 0;
      const isBetween =
        compareVersionNumbers(version, old) > 0 &&
        compareVersionNumbers(version, next) < 0;
      if (!isTo && !(isBetween && !prerelease)) return [];
      // An image can be released again with the same version of the program in it.
      const key = version.join(".");
      if (seen.has(key)) return [];
      seen.add(key);
      return [{ release, version, isTo }];
    })
    .sort((a, b) => compareVersionNumbers(b.version, a.version))
    .slice(0, mostReleases);
  const texts = wanted.flatMap(({ release }) => {
    const text = plainText(release.body ?? "");
    const title = plainText(release.name ?? "") || release.tag_name;
    return text ? [`${title}\n\n${text}`] : [];
  });
  const notes = texts.join("\n\n").slice(0, longestText);
  const { html_url: url } = wanted.find(({ isTo }) => isTo)?.release ?? {};
  return {
    ...(notes && { notes }),
    ...(url && URL.parse(url)?.protocol === "https:" && { url }),
  };
}

/** Without the signs of Markdown and HTML. */
const plainText = (text: string): string =>
  text
    .replaceAll("\r\n", "\n")
    .replace(/<!--.*?-->/gs, "")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^[\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/?[a-z][^>]*>/gi, "")
    .replace(/^#{1,6} +/gm, "")
    .replace(/^([ \t]*)\* /gm, "$1- ")
    .replace(/\*\*|__|`/g, "")
    .replace(/&(#?\w+);/g, (whole, name) => entities[name] ?? whole)
    .replace(/[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
