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

const found = object({
  tag: text(200),
  digest: text(100),
  /** The repo that the image says it comes from. */
  source: optional(text(300)),
});
const parseState = object({
  images: list(
    object({
      /** As Git has it. */
      image: text(1000),
      /** The last look that worked, in milliseconds. */
      at: optional(whole()),
      next: optional(found),
      /** The highest one, when its first number is another one. */
      major: optional(found),
      problem: optional(
        object({ since: whole(), at: whole(), text: text(1000) }),
      ),
    }),
    5000,
  ),
});
type Known = ReturnType<typeof parseState>["images"][number];
type Found = NonNullable<Known["next"]>;

export type NewerImagesOptions = {
  /** What it knows stays there, because the next process would have to ask for all of it again. */
  folder: string;
  /** The sign-ins of the machine, by the name of the registry. */
  signIns: () => Promise<Map<string, string>>;
  registry?: RegistryOptions;
  /** How long an answer counts. */
  everyMs?: number;
  now?: () => number;
};

/** Finds the versions that come after those in Git, in the registries of the images themselves. */
export class NewerImages {
  private readonly file: string;
  private readonly known: Map<string, Known>;
  /** Until when a registry wants to be left alone, by its name. */
  private readonly paused = new Map<string, number>();
  private readonly now: () => number;
  private looking: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: NewerImagesOptions) {
    this.file = join(options.folder, "newer-images.json");
    this.now = options.now ?? Date.now;
    const { images = [] } = readJson(this.file, parseState) ?? {};
    this.known = new Map(images.map((one) => [one.image, one]));
  }

  /** What is newer than an image, as far as the last look knows. */
  of(image: string): NewerImage[] {
    const { next, major } = this.known.get(image) ?? {};
    const { name, digest } = readImage(image);
    const describe = ({ tag, digest: now, source }: Found) => ({
      image,
      // Whoever has left the digest out wants to read only the version.
      to: `${name}:${tag}${digest === undefined ? "" : `@${now}`}`,
      ...(source && { source }),
    });
    return [
      ...(next ? [describe(next)] : []),
      ...(major ? [{ ...describe(major), isMajor: true }] : []),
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
      const { name, tag = "" } = readImage(image);
      const registry = client(name, access);
      const readTags = () => {
        const all = tags.get(name) ?? registry.tags();
        tags.set(name, all);
        return all;
      };
      // A name such as "stable" has none after it.
      const all = /\d/.test(tag) ? readTags : undefined;
      const { error, ...news } = await findNews(image, registry, all, before);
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

  private save(): void {
    try {
      const images = [...this.known.values()];
      writeSafely(this.file, JSON.stringify({ images }));
    } catch (error) {
      console.error("Couldn't write down the newer versions:", error);
    }
  }
}

/** What follows the first sentence is for somebody who has just pasted a file. */
const describeProblem = (error: unknown): string =>
  (error instanceof Problem && /^.+?\.(?=\s|$)/s.exec(error.message)?.[0]) ||
  "The registry can't be read.";

/** With an `error`, the rest is what could be found, and otherwise what was known before. */
async function findNews(
  image: string,
  registry: Registry,
  /** Missing when the tag isn't a version. */
  readTags: (() => Promise<string[]>) | undefined,
  before: Known,
): Promise<Pick<Known, "next" | "major"> & { error?: unknown }> {
  const { name, tag, digest } = readImage(image);
  // Only a digest names no version, and nothing says what comes after it.
  if (tag === undefined) return {};
  let error: unknown;
  /** One version that can't be read doesn't hide the others. */
  const describe = async (one: string | undefined) => {
    // Without a digest, a tag that moves on would say nothing.
    const isGood = digest !== undefined || !whyNotExact(`${name}:${one}`);
    if (one === undefined || !isGood) return undefined;
    const known = [before.next, before.major].find((old) => old?.tag === one);
    if (error instanceof RegistryBusy) return known;
    try {
      const now = await registry.digest(one);
      if (one === tag && now === digest) return undefined;
      return known?.digest === now ? known : await inspect(registry, one, now);
    } catch (problem) {
      error ??= problem;
      return known;
    }
  };
  let tags: string[] | undefined;
  try {
    tags = await readTags?.();
  } catch (error) {
    const { next, major } = before;
    return { error, ...(next && { next }), ...(major && { major }) };
  }
  const found = newerTags(tag, tags ?? []);
  let next = await describe(found.next);
  // The same version can be built again, for example with a repaired library. Some projects also delete old ones.
  const canBeRebuilt = digest !== undefined && (!tags || tags.includes(tag));
  if (!next && canBeRebuilt) next = await describe(tag);
  const major = await describe(found.major);
  return { ...(next && { next }), ...(major && { major }), error };
}

/** What Docker calls the processor of this machine. */
const architecture = process.arch === "arm64" ? "arm64" : "amd64";

/** Undefined when there is nothing for this machine, for example because it's still being published. */
async function inspect(
  registry: Registry,
  tag: string,
  digest: string,
): Promise<Found | undefined> {
  const { manifest } = await registry.manifest(digest);
  const own = manifest.manifests?.find(
    ({ platform }) =>
      platform?.os === "linux" && platform.architecture === architecture,
  );
  if (manifest.manifests && !own) return undefined;
  const { config } = own
    ? (await registry.manifest(own.digest)).manifest
    : manifest;
  const about = config && (await registry.config(config.digest));
  // An image that isn't a list says only here what it's for.
  if ((about?.architecture ?? architecture) !== architecture) return undefined;
  const labels = about?.config?.Labels;
  const source = pageIn(labels?.["org.opencontainers.image.source"]);
  return { tag, digest, ...(source && { source }) };
}

/** Written in the usual way, because `URL.parse` also takes addresses that others don't. */
function pageIn(label: unknown): string | undefined {
  const page = typeof label === "string" ? URL.parse(label) : null;
  if (page?.protocol !== "https:" || page.href.length > 300) return undefined;
  return page.href;
}
