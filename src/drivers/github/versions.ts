export type ImageChange = {
  service: string;
  /** The full image before. */
  before: string;
  /** The full image afterwards. */
  image: string;
  from: string;
  to: string;
  major: boolean;
};

const imageLine = /^(\s*image:\s*["']?)([^\s"'#]+)(["']?\s*(?:#.*)?)$/;
const image =
  /^(?<name>[^\s@${}]+?)(?::(?<tag>\w[\w.-]{0,127}))?(?:@(?<digest>sha256:[0-9a-f]{64}))?$/;

/**
 * What changes between two versions of a Compose file, or undefined when anything besides the versions
 * of images does. It compares both the lines and what they mean, because either alone can be fooled:
 * a line that looks like an image can be part of a command, and Docker may read a strange file
 * differently than this program.
 */
export function imageChanges(
  before: string,
  after: string,
): ImageChange[] | undefined {
  const [old, now] = [before, after].map((text) => text.split(/\r?\n/));
  if (old!.length !== now!.length) return undefined;
  const isVersionOnly = old!.every((line, i) => {
    const next = now![i]!;
    if (line === next) return true;
    const [a, b] = [imageLine.exec(line), imageLine.exec(next)];
    return (
      a !== null &&
      b !== null &&
      a[1] === b[1] &&
      a[3] === b[3] &&
      compareImages(a[2]!, b[2]!) !== undefined
    );
  });
  if (!isVersionOnly) return undefined;

  const changes: ImageChange[] = [];
  try {
    const same = isSame(Bun.YAML.parse(before), Bun.YAML.parse(after), []);
    return same && changes.length > 0 ? changes : undefined;
  } catch {
    return undefined;
  }

  function isSame(a: unknown, b: unknown, path: string[]): boolean {
    if (isObject(a) && isObject(b)) {
      const keys = Object.keys(a);
      return (
        Array.isArray(a) === Array.isArray(b) &&
        keys.join("\n") === Object.keys(b).join("\n") &&
        keys.every((key) => isSame(a[key], b[key], [...path, key]))
      );
    }
    if (a === b) return true;
    if (typeof a !== "string" || typeof b !== "string") return false;
    const [section = "", service = "", key] = path;
    // Compose files share settings between services in sections whose names start with "x-".
    if (section.startsWith("x-") && path.at(-1) === "image") {
      return compareImages(a, b) !== undefined;
    }
    if (section !== "services" || key !== "image" || path.length !== 3) {
      return false;
    }
    const change = compareImages(a, b);
    if (change) changes.push({ service, before: a, image: b, ...change });
    return change !== undefined;
  }
}

/** The images that differ in a file that also changes in other ways, to show and not to accept. */
export function otherChanges(before: string, after: string): ImageChange[] {
  const old = imagesIn(before);
  return Object.entries(imagesIn(after)).flatMap(([service, image]) => {
    const from = old[service];
    if (from === undefined || from === image) return [];
    const step = compareImages(from, image);
    return {
      ...{ service, before: from, image },
      ...(step ?? { from, to: image, major: false }),
    };
  });
}

/** The image of each service in a Compose file. */
export function imagesIn(file: string): Record<string, string> {
  try {
    const { services } = Bun.YAML.parse(file) as {
      services: Record<string, { image?: unknown } | null>;
    };
    return Object.fromEntries(
      Object.entries(services).flatMap(([name, service]) =>
        typeof service?.image === "string" ? [[name, service.image]] : [],
      ),
    );
  } catch {
    return {};
  }
}

/**
 * Puts the images from before an update back into a file, and changes nothing else. Undefined when the file
 * doesn't have the images of the update anymore, because somebody has changed them since then.
 */
export const takeImagesBack = (
  text: string,
  changes: Pick<ImageChange, "service" | "before" | "image">[],
) =>
  putImages(
    text,
    changes.map(({ service, before, image }) => ({
      ...{ service, before: image, image: before },
    })),
  );

/** Puts new images into a file in the same careful way. */
export function putImages(
  text: string,
  changes: Pick<ImageChange, "service" | "before" | "image">[],
): string | undefined {
  const now = imagesIn(text);
  const wanted = { ...now };
  for (const { service, before, image } of changes) {
    if (now[service] !== before) return undefined;
    wanted[service] = image;
  }
  let result = text;
  for (const { before, image } of changes) {
    const lines = result.split("\n");
    for (const [i, line] of lines.entries()) {
      const [, start, found, end] =
        imageLine.exec(line.replace(/\r$/, "")) ?? [];
      if (found !== before) continue;
      const draft = lines
        .with(i, `${start}${image}${end}${line.endsWith("\r") ? "\r" : ""}`)
        .join("\n");
      const after = imagesIn(draft);
      const old = imagesIn(result);
      // The same line can stand at a service that the update hasn't changed.
      const isWanted = Object.keys(after).every(
        (service) =>
          after[service] === old[service] || after[service] === wanted[service],
      );
      if (!isWanted || Bun.deepEquals(after, old)) continue;
      result = draft;
      break;
    }
  }
  return Bun.deepEquals(imagesIn(result), wanted) ? result : undefined;
}

/** Undefined when they are two different images, and not two versions of one. */
function compareImages(
  before: string,
  after: string,
): Pick<ImageChange, "from" | "to" | "major"> | undefined {
  const [a, b] = [before, after].map((text) => image.exec(text)?.groups);
  if (!a || !b || a.name !== b.name) return undefined;
  // Docker ignores the tag next to a digest, so the tag alone could promise something else.
  const words = ({ tag = "latest", digest }: typeof a) =>
    digest ? `${tag} (${digest.slice(7, 14)})` : tag;
  const first = ({ tag }: typeof a) => /\d+/.exec(tag ?? "")?.[0];
  return { from: words(a), to: words(b), major: first(a) !== first(b) };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
