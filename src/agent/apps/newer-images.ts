import { join } from "node:path";
import { readImage, whyNotExact } from "../../config/image.ts";
import { newerTags } from "../../config/newer-tags.ts";
import { isLocalImage } from "../../config/source.ts";
import { Problem } from "../../core/drivers.ts";
import {
  type Registry,
  type RegistryAccess,
  RegistryBusy,
  registryClient,
  type RegistryOptions,
  registryOf,
} from "../../core/registry.ts";
import { list, object, optional, text, whole } from "../shape.ts";
import { readJson, shorten, writeSafely } from "../store.ts";
import { AppProblem, type NewerImage, type NewerLook } from "./types.ts";

const minute = 60_000;
const hour = 60 * minute;
/** Most registries count requests, and few projects have a release more often. */
const usualMs = 6 * hour;
/** After a problem, which is often over by then. */
const againMs = hour;
const longestPauseMs = 24 * hour;
/** A registry is often away for some hours, and nobody has to know that. */
const patienceMs = 24 * hour;
/**
 * Docker Hub allows 100 downloads in 6 hours without a sign-in, for all computers of a home together. A
 * look at what a version is for counts as one, so most of them stay for the apps.
 */
const mostDownloads = 30;
const downloadsMs = 6 * hour;

const found = object({ tag: text(200), digest: text(100) });
const parseState = object({
  images: list(
    object({
      /** As Git has it. */
      image: text(1000),
      /** The last look that worked, in milliseconds. */
      at: optional(whole()),
      /** The repo that the image says it comes from. */
      source: optional(text(300)),
      ...{ next: optional(found), unsure: optional(found) },
      major: optional(found),
      /** The highest version, when there are more major ones after the next. */
      highest: optional(text(200)),
      /** The digest of a next one that has nothing for this machine. */
      useless: optional(text(100)),
      problem: optional(
        object({ since: whole(), at: whole(), text: text(1000) }),
      ),
    }),
    5000,
  ),
  downloads: list(object({ host: text(300), at: whole() }), 5000),
});
type Known = ReturnType<typeof parseState>["images"][number];
type Found = NonNullable<Known["next"]>;

export type NewerImagesOptions = {
  /** What it knows stays there, because the next process would have to ask for all of it again. */
  folder: string;
  /** The sign-ins of the machine, by the name of the registry. */
  signIns: () => Promise<Map<string, string>>;
  /** What an image on this machine says about where its code is. */
  sourceOf: (image: string) => Promise<string | undefined>;
  registry?: RegistryOptions;
  /** How long an answer counts. */
  everyMs?: number;
  now?: () => number;
};

/** Finds the versions that come after those in Git, in the registries of the images themselves. */
export class NewerImages {
  private readonly file: string;
  private readonly known: Map<string, Known>;
  /** The looks at what a version is for, which registries count as downloads. */
  private downloads: { host: string; at: number }[];
  /** Until when a registry wants to be left alone, by its name. */
  private readonly paused = new Map<string, number>();
  private readonly now: () => number;
  private looking: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: NewerImagesOptions) {
    this.file = join(options.folder, "newer-images.json");
    this.now = options.now ?? Date.now;
    const { images = [], downloads = [] } =
      readJson(this.file, parseState) ?? {};
    this.downloads = downloads;
    this.known = new Map(images.map((one) => [one.image, one]));
  }

  /** What is newer than an image, as far as the last look knows. */
  of(image: string): NewerImage[] {
    const { next, unsure, major, highest, source } =
      this.known.get(image) ?? {};
    const { name, digest } = readImage(image);
    const describe = (found: Found | undefined, step?: NewerImage["step"]) =>
      found
        ? [
            {
              image,
              // Whoever has left the digest out wants to read only the version.
              to: `${name}:${found.tag}${digest === undefined ? "" : `@${found.digest}`}`,
              ...(step && { step }),
              ...(step === "major" && highest && { highest }),
              ...(source && { source }),
            },
          ]
        : [];
    return [
      ...describe(next),
      ...describe(unsure, "unsure"),
      ...describe(major, "major"),
    ];
  }

  /** Why nobody has been able to look for a whole day. */
  problemOf(image: string): string | undefined {
    const { problem } = this.known.get(image) ?? {};
    return problem && problem.at - problem.since >= patienceMs
      ? problem.text
      : undefined;
  }

  /** Asks about those that it's time for. With `again`, somebody waits for it and wants to know now. */
  look(images: string[], { again = false } = {}): Promise<NewerLook> {
    // Two at once would ask everything twice.
    const next = this.looking.then(() => this.lookNow(images, again));
    this.looking = next.catch(() => {});
    return next;
  }

  private async lookNow(images: string[], again: boolean): Promise<NewerLook> {
    const wanted = new Set(
      images.filter((one) => !isLocalImage(one) && !one.includes("$")),
    );
    const due = [...wanted].filter((one) => again || this.isDue(one));
    if (due.length === 0) return { hasNews: false, problems: [] };
    const newsOf = () =>
      due.map((one) => [this.of(one), this.problemOf(one)] as const);
    const before = newsOf();
    const signIns = await this.options.signIns().catch((error: unknown) => {
      if (!(error instanceof AppProblem)) throw error;
      // Most images are for everybody. A private one then says that it can't be seen.
      return new Map<string, string>();
    });
    const byRegistry = Map.groupBy(due, (one) => registryOf(one));
    // One that is down doesn't keep the others from answering.
    const problems = await Promise.all(
      [...byRegistry].map(([host, own]) =>
        this.askOne(host, own, { auth: signIns.get(host), mayBeInside: true }),
      ),
    );
    for (const image of this.known.keys()) {
      if (!wanted.has(image)) this.known.delete(image);
    }
    this.save();
    return {
      hasNews: !Bun.deepEquals(before, newsOf()),
      problems: problems.flat(),
    };
  }

  private isDue(image: string): boolean {
    const { at, problem } = this.known.get(image) ?? {};
    const now = this.now();
    const isOver = (time: number | undefined, ms: number) =>
      // A time in the future comes from a clock that was wrong.
      time === undefined || time > now || now - time >= ms;
    const { everyMs = usualMs } = this.options;
    return problem
      ? isOver(problem.at, Math.min(againMs, everyMs))
      : isOver(at, everyMs);
  }

  /** One image after the other, so that no registry sees a crowd. Answers with a problem for each that failed. */
  private async askOne(
    host: string,
    images: string[],
    access: RegistryAccess,
  ): Promise<string[]> {
    const client = registryClient(this.options.registry);
    /** Several services can use one project in different versions. */
    const tags = new Map<string, Promise<string[]>>();
    const lastOf = (image: string) => {
      const { at = 0, problem } = this.known.get(image) ?? {};
      return Math.max(at, problem?.at ?? 0);
    };
    const problems: string[] = [];
    // When it wants fewer requests, those that have waited longest come first the next time.
    for (const image of images.toSorted((a, b) => lastOf(a) - lastOf(b))) {
      if ((this.paused.get(host) ?? 0) > this.now()) {
        problems.push(`${host} wants fewer requests.`);
        continue;
      }
      const before = this.known.get(image) ?? { image };
      const { error, ...news } = await findNews(image, before, {
        registry: (name) => client(name, access),
        readTags(name, registry) {
          const all = tags.get(name) ?? registry.tags();
          tags.set(name, all);
          return all;
        },
        spendDownload: () => this.spendDownload(host),
      });
      const page = await this.options.sourceOf(image).catch(() => undefined);
      const source = pageIn(page) ?? before.source;
      if (source) news.source = source;
      const now = this.now();
      if (error === undefined) {
        this.known.set(image, { image, at: now, ...news });
        continue;
      }
      if (error instanceof RegistryBusy) {
        const waitMs = Math.min(error.againMs ?? hour, longestPauseMs);
        this.paused.set(host, now + waitMs);
      }
      if (!(error instanceof Problem)) console.error(`${image}:`, error);
      const text = shorten(describeProblem(error), 900);
      const since = before.problem?.since ?? now;
      this.known.set(image, {
        ...{ image, ...(before.at !== undefined && { at: before.at }) },
        ...news,
        problem: { since, at: now, text },
      });
      problems.push(text);
    }
    return problems;
  }

  /** Throws when the rest should stay for the apps. */
  private spendDownload(host: string): void {
    const now = this.now();
    this.downloads = this.downloads.filter(
      ({ at }) => at <= now && now - at < downloadsMs,
    );
    const own = this.downloads.filter((one) => one.host === host);
    if (own.length >= mostDownloads) {
      throw new Problem(
        `Many apps have new versions, and ${host} counts each look at one as a download. The others follow in a few hours.`,
      );
    }
    this.downloads.push({ host, at: now });
  }

  private save(): void {
    try {
      const images = [...this.known.values()];
      const { downloads } = this;
      writeSafely(this.file, JSON.stringify({ images, downloads }));
    } catch (error) {
      console.error("Couldn't write down the newer versions:", error);
    }
  }
}

/** What follows the first sentence is for somebody who has just pasted a file. */
const describeProblem = (error: unknown): string =>
  (error instanceof Problem && /^.+?\.(?=\s|$)/s.exec(error.message)?.[0]) ||
  "The registry can't be read.";

type Tools = {
  registry: (name: string) => Registry;
  readTags: (name: string, registry: Registry) => Promise<string[]>;
  /** Throws when there have been enough of them. */
  spendDownload: () => void;
};
type News = Partial<
  Pick<Known, "next" | "unsure" | "major" | "highest" | "useless" | "source">
> & { error?: unknown };

/** With an `error`, the rest is what could be found, and otherwise what was known before. */
async function findNews(
  image: string,
  { image: _, at: __, problem: ___, ...before }: Known,
  { registry: connect, readTags, spendDownload }: Tools,
): Promise<News> {
  const { name, tag, digest } = readImage(image);
  // Only a digest names no version, and nothing says what comes after it.
  if (tag === undefined) return {};
  let registry: Registry;
  let tags: string[] | undefined;
  try {
    registry = connect(name);
    // A name such as "stable" has none after it.
    if (/\d/.test(tag)) tags = await readTags(name, registry);
  } catch (error) {
    return { ...before, error };
  }
  const { useless } = before;
  const news: News = { ...(useless && { useless }) };
  /** One version that can't be read doesn't hide the others. */
  const describe = async (
    kind: "next" | "unsure" | "major",
    wanted: string | undefined,
  ): Promise<void> => {
    // Without a digest, a tag that moves on would say nothing.
    const isGood = digest !== undefined || !whyNotExact(`${name}:${wanted}`);
    if (wanted === undefined || !isGood) return;
    const known = before[kind]?.tag === wanted ? before[kind] : undefined;
    try {
      if (news.error instanceof RegistryBusy) throw news.error;
      const now = await registry.digest(wanted);
      if (wanted === tag && now === digest) return;
      // A person looks at the others first, and that isn't worth a download.
      const isUnknown = kind === "next" && known?.digest !== now;
      if (isUnknown && now === useless) return;
      if (isUnknown) {
        spendDownload();
        if (!(await isForThisMachine(registry, now))) {
          news.useless = now;
          return;
        }
      }
      news[kind] = { tag: wanted, digest: now };
    } catch (error) {
      news.error ??= error;
      if (known) news[kind] = known;
    }
  };
  const { next, unsure, major, highest } = newerTags(tag, tags ?? [], name);
  await describe("next", next);
  // The same version can be built again, for example with a repaired library. Some projects also delete old ones.
  const canBeRebuilt = digest !== undefined && (!tags || tags.includes(tag));
  if (!news.next && canBeRebuilt) await describe("next", tag);
  await describe("unsure", unsure);
  await describe("major", major);
  if (highest) news.highest = highest;
  return news;
}

/** What Docker calls the processor of this machine. */
const architecture = process.arch === "arm64" ? "arm64" : "amd64";

/** A version may have nothing for it, for example because it's still being published. */
async function isForThisMachine(
  registry: Registry,
  digest: string,
): Promise<boolean> {
  const { manifests, config } = (await registry.manifest(digest)).manifest;
  if (manifests) {
    return manifests.some(
      ({ platform }) =>
        platform?.os === "linux" && platform.architecture === architecture,
    );
  }
  // An image that isn't a list says only in its config what it's for.
  const about = config && (await registry.config(config.digest));
  return (about?.architecture ?? architecture) === architecture;
}

/** Written in the usual way, because `URL.parse` also takes addresses that others don't. */
function pageIn(label: unknown): string | undefined {
  const page = typeof label === "string" ? URL.parse(label) : null;
  if (page?.protocol !== "https:" || page.href.length > 300) return undefined;
  return page.href;
}
