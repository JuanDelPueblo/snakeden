import {
  currentTags,
  floats,
  isEarly,
  isPlain,
  isTag,
  needsEachStep,
  newerTags,
} from "../../config/newer-tags.ts";

/** What an image says about itself. Anybody can write anything there. */
export type ImageFacts = {
  digest: string;
  /** Whether it has something for this machine. */
  fits: boolean;
  /** When it was made, in milliseconds. */
  madeAt?: number;
  /** The version of the program in it, or of what it's built on. */
  version?: string;
};

/** As a registry and Docker have them. */
export type ImageLabels = { created?: string; labels?: Record<string, string> };

export function readFacts(
  { created, labels = {} }: ImageLabels,
  /** The name of the image, without a version. */
  name: string,
): Pick<ImageFacts, "madeAt" | "version"> {
  const madeAt = Date.parse(created ?? "");
  // Programs that make the same image each time write 1970 or 1980.
  const isReal = madeAt > Date.parse("2013-01-01") && madeAt < Date.now() + day;
  const version = labels["org.opencontainers.image.version"];
  // An image takes over the labels of the one it's built on, such as those of Ubuntu.
  const of = labels["org.opencontainers.image.ref.name"];
  const isOwn = of === undefined || of === name.split("/").at(-1);
  return {
    ...(isReal && { madeAt }),
    ...(isOwn && isTag(version) && { version }),
  };
}

const day = 86_400_000;
const month = 30.4 * day;
/** After that long, somebody should look at what has changed. */
const mostMonths = 6;

export const reasons = {
  early: "Versions before 1.0 can change a lot.",
  eachStep:
    "GitLab needs some versions in between. Check its upgrade path first.",
  notCurrent: "Not marked as stable by the project.",
  older: "Built before the version you have.",
  noDate: "The image doesn't say when it was made.",
  together: "Another image of this app can't come along yet.",
  noVersion: "The image doesn't say which version it is.",
  late: (months: number) =>
    months < 24
      ? `Released ${months} months after yours.`
      : `Released ${Math.round(months / 12)} years after yours.`,
};

export type ProofTools = {
  /** Both cost a download when they aren't known yet. The one of now can be gone. */
  factsOfNow: () => Promise<ImageFacts | undefined>;
  factsOf: (digest: string) => Promise<ImageFacts>;
  /** Costs nothing. */
  digestOf: (tag: string) => Promise<string>;
  /** The versions behind a tag such as "latest", as other tags name them. */
  versions: (digest: string) => Promise<{ from?: string; to?: string }>;
};

type Step = {
  /** The name of the image, and its tag of now and the one that it would get. */
  name: string;
  from: string;
  to: string;
  digest: string;
  /** All tags of the image. */
  tags: string[];
};

/** Why a person has to decide, or undefined when the step can be made without asking. */
export type Verdict = { why?: string; isMajor?: true } | undefined;

/** Another number after the second one, or a new image under the tag of a whole version. */
export async function proveSmall(
  { name, from, to, digest }: Pick<Step, "name" | "from" | "to" | "digest">,
  tools: ProofTools,
): Promise<Verdict> {
  if (needsEachStep(name)) return { why: reasons.eachStep };
  const [now, next] = [await tools.factsOfNow(), await tools.factsOf(digest)];
  const isKnown = areDated(now, next);
  if (isKnown) {
    return next.madeAt! < now!.madeAt! ? { why: reasons.older } : undefined;
  }
  // Three numbers in order say enough. Anything else could be left from another way to count.
  return from !== to && isPlain(from) && isPlain(to)
    ? undefined
    : { why: reasons.noDate };
}

/** Another second number or another month. The project itself has to say that this is what people should use. */
export async function proveMinor(
  { name, from, to, digest, tags }: Step,
  tools: ProofTools,
): Promise<Verdict> {
  if (needsEachStep(name)) return { why: reasons.eachStep };
  if (isEarly(from)) return { why: reasons.early };
  if (!(await isCurrent(to, digest, tags, tools))) {
    return { why: reasons.notCurrent };
  }
  return await proveTime(digest, tools);
}

async function proveTime(digest: string, tools: ProofTools): Promise<Verdict> {
  const [now, next] = [await tools.factsOfNow(), await tools.factsOf(digest)];
  if (!areDated(now, next)) return { why: reasons.noDate };
  const months = (next.madeAt! - now!.madeAt!) / month;
  if (months < 0) return { why: reasons.older };
  return months > mostMonths
    ? { why: reasons.late(Math.round(months)) }
    : undefined;
}

/** The same date for two different images says as little as none. */
const areDated = (now: ImageFacts | undefined, next: ImageFacts): boolean =>
  now?.madeAt !== undefined &&
  next.madeAt !== undefined &&
  now.madeAt !== next.madeAt;

/** Whether the project means everybody with a version. */
export async function isCurrent(
  tag: string,
  digest: string,
  tags: string[],
  { digestOf }: Pick<ProofTools, "digestOf">,
): Promise<boolean> {
  const all = new Set(tags);
  for (const name of currentTags(tag)) {
    if (all.has(name) && (await digestOf(name)) === digest) return true;
  }
  return false;
}

/** A new image under a tag that leads to one version after the other, such as "latest". */
export async function proveMoved(
  { name, to: tag, digest, tags }: Step,
  tools: ProofTools,
): Promise<{ verdict: Verdict; names?: { from: string; to: string } }> {
  if (needsEachStep(name)) return { verdict: { why: reasons.eachStep } };
  const open = floats(tag, tags, name);
  // "1.28" only leads to another number after the second, and "16" only to another one after the first.
  if (open === "small" || open === undefined) {
    const own = { name, from: tag, to: tag, digest };
    return { verdict: await proveSmall(own, tools) };
  }
  if (open === "minor") return { verdict: await proveTime(digest, tools) };
  const { from, to } = await tools.versions(digest);
  if (!from || !to) return { verdict: { why: reasons.noVersion } };
  const prove = async (): Promise<Verdict> => {
    if (from === to) {
      return await proveSmall({ name, from, to, digest }, tools);
    }
    const step = newerTags(from, [from, to], name);
    if (step.major) return { isMajor: true };
    if (step.next) return await proveSmall({ name, from, to, digest }, tools);
    if (!step.minor) return isEarly(from) ? { why: reasons.early } : {};
    const isStable =
      /^(latest|stable|release)([-_.]|$)/.test(tag) ||
      (await isCurrent(tag, digest, tags, tools));
    return isStable
      ? await proveTime(digest, tools)
      : { why: reasons.notCurrent };
  };
  return { verdict: await prove(), names: { from, to } };
}
