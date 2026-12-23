import { readImage } from "../../config/image.ts";

export type ImageChange = {
  service: string;
  /** The full image before. */
  before: string;
  /** The full image afterwards. */
  image: string;
};

type Compose = { services?: Record<string, { image?: unknown } | null> };

function read(file: string): Compose {
  try {
    const all: unknown = Bun.YAML.parse(file);
    return typeof all === "object" && all !== null ? all : {};
  } catch {
    return {};
  }
}

/** The image of each service in a Compose file. */
export function imagesIn(file: string): Record<string, string> {
  const { services } = read(file);
  if (typeof services !== "object" || services === null) return {};
  return Object.fromEntries(
    Object.entries(services).flatMap(([name, service]) =>
      typeof service?.image === "string" ? [[name, service.image]] : [],
    ),
  );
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

/**
 * Puts new images into a file in the same careful way, however they are written there. It tries each place
 * where the old name stands, and keeps those that change what it wants.
 */
export function putImages(
  text: string,
  changes: ImageChange[],
): string | undefined {
  const start = read(text);
  const now = imagesIn(text);
  const wanted = { ...now };
  for (const { service, before, image } of changes) {
    if (now[service] !== before) return undefined;
    wanted[service] = image;
  }
  let result = text;
  for (const { before, image } of changes) {
    for (let from = 0; ;) {
      const at = result.indexOf(before, from);
      if (at < 0) break;
      from = at + 1;
      const draft =
        result.slice(0, at) + image + result.slice(at + before.length);
      const [old, after] = [imagesIn(result), imagesIn(draft)];
      if (Bun.deepEquals(after, old)) continue;
      // The same name can stand at a service that the update hasn't changed.
      const isWanted = Object.keys({ ...old, ...after }).every(
        (service) =>
          after[service] === old[service] || after[service] === wanted[service],
      );
      if (!isWanted) continue;
      result = draft;
      from = at + image.length;
    }
  }
  const services = Object.fromEntries(
    Object.entries(start.services ?? {}).map(([name, service]) => [
      name,
      name in wanted ? { ...service, image: wanted[name] } : service,
    ]),
  );
  // Parts that services share are theirs too. Everything else has to be as before.
  const own = ({ ...all }: Compose) =>
    Object.fromEntries(
      Object.entries(all).filter(([key]) => !key.startsWith("x-")),
    );
  return Bun.deepEquals(own(read(result)), own({ ...start, services }))
    ? result
    : undefined;
}

/** What to call both versions of an image. The digest only matters when the rest is the same. */
export function describeStep({
  before,
  image,
  names,
}: ImageChange & { names?: { from: string; to: string } }): {
  from: string;
  to: string;
} {
  const [old, next] = [readImage(before), readImage(image)];
  const nameOf = ({ tag = "latest", digest }: typeof old) =>
    old.tag === next.tag && digest ? `${tag} (${digest.slice(7, 14)})` : tag;
  if (names && names.from !== names.to && old.tag === next.tag) {
    const { tag = "latest" } = old;
    return { from: `${tag} (${names.from})`, to: `${tag} (${names.to})` };
  }
  return { from: nameOf(old), to: nameOf(next) };
}
