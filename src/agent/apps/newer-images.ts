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
import { AppProblem, type NewerImage } from "./types.ts";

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
  private looking = Promise.resolve(false);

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

  /**
   * Asks about those that it's time for. With `again`, somebody waits for it and wants to know now. Answers
   * whether it knows anything else than before.
   */
  look(images: string[], { again = false } = {}): Promise<boolean> {
    // Two at once would ask everything twice.
    const next = this.looking.then(() => this.lookNow(images, again));
    this.looking = next.catch(() => false);
    return next;
  }

  private async lookNow(images: string[], again: boolean): Promise<boolean> {
    const wanted = new Set(
      images.filter((one) => !isLocalImage(one) && !one.includes("$")),
    );
    const due = [...wanted].filter((one) => again || this.isDue(one));
    if (due.length === 0) return false;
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
    await Promise.all(
      [...byRegistry].map(([host, own]) =>
        this.askOne(host, own, { auth: signIns.get(host), mayBeInside: true }),
      ),
    );
    for (const image of this.known.keys()) {
      if (!wanted.has(image)) this.known.delete(image);
    }
    this.save();
    return !Bun.deepEquals(before, newsOf());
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

  /** One image after the other, so that no registry sees a crowd. */
  private async askOne(
    host: string,
    images: string[],
    access: RegistryAccess,
  ): Promise<void> {
    const client = registryClient(this.options.registry);
    /** Several services can use one project in different versions. */
    const tags = new Map<string, Promise<string[]>>();
    const lastOf = (image: string) => {
      const { at = 0, problem } = this.known.get(image) ?? {};
      return Math.max(at, problem?.at ?? 0);
    };
    // When it wants fewer requests, those that have waited longest come first the next time.
    for (const image of images.toSorted((a, b) => lastOf(a) - lastOf(b))) {
      const until = this.paused.get(host) ?? 0;
      if (until > this.now()) return;
      const before = this.known.get(image) ?? { image };
      try {
        const { name, tag } = readImage(image);
        const registry = client(name, access);
        const all =
          tags.get(name) ??
          // A name such as "stable" has none after it.
          (/\d/.test(tag ?? "") ? registry.tags() : Promise.resolve([]));
        tags.set(name, all);
        const news = await findNews(image, registry, all, before);
        this.known.set(image, { image, at: this.now(), ...news });
      } catch (error) {
        const isBusy = error instanceof RegistryBusy;
        if (isBusy) {
          const waitMs = Math.min(error.againMs ?? hour, longestPauseMs);
          this.paused.set(host, this.now() + waitMs);
        }
        const isKnown = error instanceof Problem;
        if (!isKnown) console.error(`${image}:`, error);
        const now = this.now();
        const since = before.problem?.since ?? now;
        // What follows is for somebody who has just pasted a file.
        const [text = ""] = (isKnown &&
          /^.+?\.(?=\s|$)/s.exec(error.message)) || [
          "The registry can't be read.",
        ];
        // What was found before is still there.
        this.known.set(image, {
          ...before,
          problem: { since, at: now, text: shorten(text, 900) },
        });
        if (isBusy) return;
      }
    }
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

async function findNews(
  image: string,
  registry: Registry,
  /** Not awaited when the tag isn't a version. */
  tags: Promise<string[]>,
  before: Known,
): Promise<Pick<Known, "next" | "major">> {
  const { name, tag, digest } = readImage(image);
  // Only a digest names no version, and nothing says what comes after it.
  if (tag === undefined) return {};
  const isGood = (next: string | undefined) =>
    // Without a digest, a tag that moves on would say nothing.
    next !== undefined &&
    (digest !== undefined || !whyNotExact(`${name}:${next}`));
  const { next, major } = newerTags(tag, await tags);
  const describe = async (tag: string): Promise<Found | undefined> => {
    const now = await registry.digest(tag);
    const known = [before.next, before.major].find(
      (one) => one?.tag === tag && one.digest === now,
    );
    return known ?? (await inspect(registry, tag, now));
  };
  let follows = isGood(next) ? await describe(next!) : undefined;
  if (!follows && digest !== undefined) {
    // The same version can be built again, for example with a repaired library.
    const now = await describe(tag);
    if (now?.digest !== digest) follows = now;
  }
  const step = isGood(major) ? await describe(major!) : undefined;
  return { ...(follows && { next: follows }), ...(step && { major: step }) };
}

const architectures: Partial<Record<NodeJS.Architecture, string>> = {
  x64: "amd64",
  arm64: "arm64",
};

/** Undefined when there is nothing for this machine, for example because it's still being published. */
async function inspect(
  registry: Registry,
  tag: string,
  digest: string,
): Promise<Found | undefined> {
  const { manifest } = await registry.manifest(digest);
  const own = manifest.manifests?.find(
    ({ platform }) =>
      platform?.os === "linux" &&
      platform.architecture === architectures[process.arch],
  );
  if (manifest.manifests && !own) return undefined;
  const { config } = own
    ? (await registry.manifest(own.digest)).manifest
    : manifest;
  const labels =
    config && (await registry.config(config.digest)).config?.Labels;
  const source = labels?.["org.opencontainers.image.source"];
  return { tag, digest, ...(isPage(source) && { source }) };
}

const isPage = (text: unknown): text is string =>
  typeof text === "string" &&
  text.length <= 300 &&
  URL.parse(text)?.protocol === "https:";
