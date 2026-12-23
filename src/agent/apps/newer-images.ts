import { join } from "node:path";
import { readImage, whyNotExact } from "../../config/image.ts";
import {
  isEarly,
  needsEachStep,
  newerTags,
  siblingsOf,
} from "../../config/newer-tags.ts";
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
import { flag, list, object, optional, text, whole } from "../shape.ts";
import { readJson, shorten, writeSafely } from "../store.ts";
import { AppProblem, type NewerImage, type NewerLook } from "./types.ts";
import {
  type ImageFacts,
  type ImageLabels,
  isCurrent,
  type ProofTools,
  proveMinor,
  proveMoved,
  proveSmall,
  readFacts,
  reasons,
  type Verdict,
} from "./version-proof.ts";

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
 * look at what is in a version counts as one or two, so most of them stay for the apps.
 */
const mostDownloads = 30;
/** One app with many images doesn't keep the others waiting. */
const mostOfOneApp = 10;
const downloadsMs = 6 * hour;

const found = object({ tag: text(200), digest: text(100) });
const facts = object({
  ...{ digest: text(100), fits: flag, madeAt: optional(whole()) },
  version: optional(text(200)),
});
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
      /** Why a person has to decide about these two. */
      ...{ unsureWhy: optional(text(300)), majorWhy: optional(text(300)) },
      /** The highest version, when there are more major ones after the next. */
      highest: optional(text(200)),
      /** What was read about versions, because it never changes and counts as a download. */
      facts: optional(list(facts, 10)),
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

export type LocalImage = ImageLabels & { source?: string };

export type NewerImagesOptions = {
  /** What it knows stays there, because the next process would have to ask for all of it again. */
  folder: string;
  /** The sign-ins of the machine, by the name of the registry. */
  signIns: () => Promise<Map<string, string>>;
  /** What Docker knows of an image on this machine. */
  local: (image: string) => Promise<LocalImage | undefined>;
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
    const { next, unsure, unsureWhy, major, majorWhy, highest, source } =
      this.known.get(image) ?? {};
    const { name, digest } = readImage(image);
    const describe = (
      found: Found | undefined,
      step?: NewerImage["step"],
      why?: string,
    ) =>
      found
        ? [
            {
              image,
              // Whoever has left the digest out wants to read only the version.
              to: `${name}:${found.tag}${digest === undefined ? "" : `@${found.digest}`}`,
              ...(step && { step }),
              ...(why && { why }),
              ...(step === "major" && highest && { highest }),
              ...(source && { source }),
            },
          ]
        : [];
    return [
      ...describe(next),
      ...describe(unsure, "unsure", unsureWhy),
      ...describe(major, "major", majorWhy),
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
  look(
    images: string[],
    {
      again = false,
      /** Which app an image is for. */
      appOf = (image: string) => image,
    } = {},
  ): Promise<NewerLook> {
    // Two at once would ask everything twice.
    const next = this.looking.then(() => this.lookNow(images, again, appOf));
    this.looking = next.catch(() => {});
    return next;
  }

  private async lookNow(
    images: string[],
    again: boolean,
    appOf: (image: string) => string,
  ): Promise<NewerLook> {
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
    const spent = new Map<string, number>();
    const byRegistry = Map.groupBy(due, (one) => registryOf(one));
    // One that is down doesn't keep the others from answering.
    const problems = await Promise.all(
      [...byRegistry].map(([host, own]) =>
        this.askOne(
          ...([host, own] as const),
          { auth: signIns.get(host), mayBeInside: true },
          (image) => {
            const count = spent.get(appOf(image)) ?? 0;
            if (count >= mostOfOneApp) throw enoughDownloads(host);
            this.spendDownload(host);
            spent.set(appOf(image), count + 1);
          },
        ),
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
    spendDownload: (image: string) => void,
  ): Promise<string[]> {
    const client = registryClient(this.options.registry);
    /** Several services can use one project in different versions. */
    const tags = new Map<string, Promise<string[]>>();
    // Without the tries that failed, or those that had no turn would stay behind the others forever.
    const lastOf = (image: string) => this.known.get(image)?.at ?? 0;
    const problems: string[] = [];
    // When it wants fewer requests, those that have waited longest come first the next time.
    for (const image of images.toSorted((a, b) => lastOf(a) - lastOf(b))) {
      const waitMs = (this.paused.get(host) ?? 0) - this.now();
      // A longer one comes from a clock that was wrong.
      if (waitMs > 0 && waitMs <= longestPauseMs) {
        problems.push(`${host} wants fewer requests.`);
        continue;
      }
      const before = this.known.get(image) ?? { image };
      const local = await this.options.local(image).catch(() => undefined);
      const { error, ...news } = await findNews(image, before, {
        registry: (name) => client(name, access),
        readTags(name, registry) {
          const all = tags.get(name) ?? registry.tags();
          tags.set(name, all);
          return all;
        },
        spendDownload: () => spendDownload(image),
        local,
      });
      const source = pageIn(local?.source) ?? before.source;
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
    if (own.length >= mostDownloads) throw enoughDownloads(host);
    this.downloads.push({ host, at: now });
    // The registry counts it too, whatever happens to this process now.
    this.save();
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

const enoughDownloads = (host: string) =>
  new Problem(
    `Many apps have new versions, and ${host} counts each look at one as a download. The others follow in a few hours.`,
  );

/** What follows the first sentence is for somebody who has just pasted a file. */
const describeProblem = (error: unknown): string =>
  (error instanceof Problem && /^.+?\.(?=\s|$)/s.exec(error.message)?.[0]) ||
  "The registry can't be read.";

const mostSiblings = 8;

type Tools = {
  registry: (name: string) => Registry;
  readTags: (name: string, registry: Registry) => Promise<string[]>;
  /** Throws when there have been enough of them. */
  spendDownload: () => void;
  local: LocalImage | undefined;
};
type News = Partial<Omit<Known, "image" | "at" | "problem">> & {
  error?: unknown;
};

/** With an `error`, the rest is what could be found, and otherwise what was known before. */
async function findNews(
  image: string,
  { image: _, at: __, problem: ___, ...before }: Known,
  { registry: connect, readTags, spendDownload, local }: Tools,
): Promise<News> {
  const { name, tag, digest } = readImage(image);
  // Only a digest names no version, and nothing says what comes after it.
  if (tag === undefined) return {};
  let registry: Registry;
  let tags: string[] = [];
  try {
    registry = connect(name);
    // A name such as "stable" has none after it, but the project may move it together with others.
    if (/\d/.test(tag) || digest !== undefined) {
      tags = await readTags(name, registry);
    }
  } catch (error) {
    return { ...before, error };
  }

  const news: News = {};
  const digests = new Map<string, Promise<string>>();
  const digestOf = (one: string) => {
    const found = digests.get(one) ?? registry.digest(one);
    digests.set(one, found);
    return found;
  };
  const factsOf = async (wanted: string): Promise<ImageFacts> => {
    const known = [...(news.facts ?? []), ...(before.facts ?? [])];
    const found =
      known.find((one) => one.digest === wanted) ??
      (await inspect(registry, name, wanted, spendDownload));
    if (!news.facts?.includes(found)) (news.facts ??= []).push(found);
    return found;
  };
  const own = local && readFacts(local, name);
  const tools: ProofTools = {
    digestOf,
    factsOf,
    async factsOfNow() {
      if (own?.madeAt) return { digest: "", fits: true, ...own };
      try {
        return await factsOf(digest ?? (await digestOf(tag)));
      } catch (error) {
        // Projects delete old versions. Without this one, a person decides.
        if (error instanceof Problem && error.status === 422) return undefined;
        throw error;
      }
    },
  };

  const isGood = (wanted: string | undefined): wanted is string =>
    // Without a digest, a tag that moves on would say nothing.
    wanted !== undefined &&
    (digest !== undefined || !whyNotExact(`${name}:${wanted}`));
  /** One version that can't be read doesn't hide the others, and what was known of it stays. */
  const attempt = async (wanted: string, work: () => Promise<void>) => {
    try {
      if (news.error instanceof RegistryBusy) throw news.error;
      await work();
    } catch (error) {
      news.error ??= error;
      for (const kind of ["next", "unsure", "major"] as const) {
        if (before[kind]?.tag === wanted) news[kind] ??= before[kind];
      }
      news.unsureWhy ??= before.unsureWhy;
      news.majorWhy ??= before.majorWhy;
    }
  };
  /** Takes over a version without asking only when `prove` has nothing to say. */
  const consider = async (
    wanted: string,
    prove: (digest: string) => Promise<Verdict>,
  ) => {
    await attempt(wanted, async () => {
      const found = { tag: wanted, digest: await digestOf(wanted) };
      if (wanted === tag && found.digest === digest) return;
      const verdict = await prove(found.digest);
      // Nothing for this machine, for example because it's still being published.
      const known = news.facts?.find((one) => one.digest === found.digest);
      if (known?.fits === false) return;
      if (!verdict) {
        news.next = found;
      } else if (verdict.isMajor) {
        news.major = found;
        news.majorWhy = verdict.why;
      } else if (!news.unsure) {
        news.unsure = found;
        news.unsureWhy = verdict.why;
      }
    });
  };

  /** Of several versions of one day, the one that the project means. */
  const pick = async (wanted: string | undefined) => {
    const all = wanted === undefined ? [] : siblingsOf(wanted, tags);
    if (all.length < 2) return wanted;
    for (const one of all.slice(-mostSiblings)) {
      const isIt = async () => isCurrent(one, await digestOf(one), tags, tools);
      if (await isIt().catch(() => false)) return one;
    }
    return wanted;
  };
  const names = newerTags(tag, tags, name);
  const { unsure, major, highest } = names;
  const [next, minor] = [await pick(names.next), await pick(names.minor)];
  if (isGood(unsure)) {
    await attempt(unsure, async () => {
      news.unsure = { tag: unsure, digest: await digestOf(unsure) };
      if (needsEachStep(name)) news.unsureWhy = reasons.eachStep;
      else if (isEarly(tag)) news.unsureWhy = reasons.early;
    });
  }
  const step = (to: string, digest: string) => ({
    ...{ name, from: tag, to, digest, tags },
  });
  if (isGood(minor)) {
    await consider(minor, (to) => proveMinor(step(minor, to), tools));
  }
  if (!news.next && isGood(next)) {
    await consider(next, (to) => proveSmall(step(next, to), tools));
  }
  // The same version can be built again, for example with a repaired library.
  const canBeRebuilt = digest !== undefined && tags.includes(tag);
  if (!news.next && canBeRebuilt) {
    await consider(tag, (to) => proveMoved(step(tag, to), tools));
  }
  if (isGood(major)) {
    await attempt(major, async () => {
      news.major = { tag: major, digest: await digestOf(major) };
      delete news.majorWhy;
    });
  }
  if (highest) news.highest = highest;
  return news;
}

/** What Docker calls the processor of this machine. */
const architecture = process.arch === "arm64" ? "arm64" : "amd64";

async function inspect(
  registry: Registry,
  name: string,
  digest: string,
  spendDownload: () => void,
): Promise<ImageFacts> {
  spendDownload();
  let { manifest } = await registry.manifest(digest);
  if (manifest.manifests) {
    const own = manifest.manifests.find(
      ({ platform }) =>
        platform?.os === "linux" && platform.architecture === architecture,
    );
    if (!own) return { digest, fits: false };
    spendDownload();
    ({ manifest } = await registry.manifest(own.digest));
  }
  const about = manifest.config
    ? await registry.config(manifest.config.digest)
    : {};
  const { created, config } = about;
  return {
    digest,
    // An image that isn't a list says only here what it's for.
    fits: (about.architecture ?? architecture) === architecture,
    ...readFacts({ created, labels: config?.Labels ?? {} }, name),
  };
}

/** Written in the usual way, because `URL.parse` also takes addresses that others don't. */
function pageIn(label: unknown): string | undefined {
  const page = typeof label === "string" ? URL.parse(label) : null;
  if (page?.protocol !== "https:" || page.href.length > 300) return undefined;
  return page.href;
}
