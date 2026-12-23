import { readImage } from "../../config/image.ts";

export type ImageChange = {
  service: string;
  /** The full image before. */
  before: string;
  /** The full image afterwards. */
  image: string;
};

const imageLine = /^(\s*image:\s*["']?)([^\s"'#]+)(["']?\s*(?:#.*)?)$/;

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
export const takeImagesBack = (text: string, changes: ImageChange[]) =>
  putImages(
    text,
    changes.map(({ service, before, image }) => ({
      ...{ service, before: image, image: before },
    })),
  );

/** Puts new images into a file in the same careful way. */
export function putImages(
  text: string,
  changes: ImageChange[],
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

/** What to call both versions of an image. The digest only matters when the rest is the same. */
export function describeStep({ before, image }: ImageChange): {
  from: string;
  to: string;
} {
  const [old, next] = [readImage(before), readImage(image)];
  const nameOf = ({ tag = "latest", digest }: typeof old) =>
    old.tag === next.tag && digest ? `${tag} (${digest.slice(7, 14)})` : tag;
  return { from: nameOf(old), to: nameOf(next) };
}
