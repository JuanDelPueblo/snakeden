import { readImage, whyNotExact } from "../../config/image.ts";
import { isTag, versionsBehind } from "../../config/newer-tags.ts";
import { type ImageFacts, Problem } from "../../core/drivers.ts";
import {
  type ImageConfig,
  isDigest,
  type Registry,
  registryClient,
  type RegistryOptions,
  silent,
} from "../../core/registry.ts";

/** Asks the registry of an image what the image is now. */
export function describeImages(
  options: RegistryOptions = {},
): (image: string) => Promise<ImageFacts> {
  const client = registryClient({ pauseMs: 2_000, ...options });
  return async (image) => {
    const { name, tag, digest: wanted } = readImage(image);
    if (!/^[a-z0-9][\w.:/-]*$/i.test(name) || !isReference(tag, wanted)) {
      throw new Problem(`"${image}" isn't the name of an image.`, 422);
    }
    const registry = client(name);
    const top = await registry.manifest(wanted ?? tag ?? "latest");
    if (wanted && top.digest !== wanted) throw silent(name);
    const { digest } = top;
    // What it is made for differs only in the programs.
    const one = top.manifest.manifests?.find(
      ({ platform }) =>
        platform?.os === "linux" && platform.architecture === "amd64",
    );
    const own = one ?? top.manifest.manifests?.[0];
    const { config: described } = own
      ? (await registry.manifest(own.digest)).manifest
      : top.manifest;
    const { config } = described ? await registry.config(described.digest) : {};
    /** The tag that names this very image and won't move on. */
    const exact = async () => {
      if (tag !== undefined && !whyNotExact(`${name}:${tag}`)) return tag;
      const own = versionsIn(config, tag)
        .filter((next) => !whyNotExact(`${name}:${next}`))
        .slice(0, 6);
      for (const next of new Set(own)) {
        const found = await registry.manifest(next).catch(() => undefined);
        if (found?.digest === digest) return next;
      }
      return await findVersion(registry, tag ?? "latest", digest);
    };
    const version = await exact();
    const kept = version ?? tag ?? "latest";
    return {
      image: `${name}:${kept}@${digest}`,
      ...(version !== undefined && { version }),
      volumes: Object.keys(config?.Volumes ?? {}),
      ports: Object.keys(config?.ExposedPorts ?? {}),
      ...(config?.User && { user: config.User }),
    };
  };
}

/** Longer lists take longer than anybody wants to wait here. */
const mostParts = 20;
const mostTries = 12;

/** Many images don't say their version. Then one of the highest tags leads to the same image. */
async function findVersion(
  registry: Registry,
  tag: string,
  digest: string,
): Promise<string | undefined> {
  try {
    const all = versionsBehind(tag, await registry.tags(mostParts));
    for (const one of all.slice(0, mostTries)) {
      if ((await registry.digest(one)) === digest) return one;
    }
  } catch (error) {
    // The digest alone is enough to install it.
    if (!(error instanceof Problem)) throw error;
  }
  return undefined;
}

/** What an image says about its version, in the ways in which projects name their tags. */
function versionsIn(
  config: ImageConfig["config"],
  tag: string | undefined,
): string[] {
  const label = config?.Labels?.["org.opencontainers.image.version"]?.trim();
  const numbers = (config?.Env ?? []).flatMap((one) => {
    const [, number] = /^\w+_VERSION=v?(\d+(?:\.\d+)+)/.exec(one) ?? [];
    return number ? [number] : [];
  });
  // As in "18-alpine".
  const [, ending = ""] = /^\d+(-[a-z][\w.-]*)$/i.exec(tag ?? "") ?? [];
  return [
    // Many projects write the "v" only in one of the two places.
    ...(label ? [label, `v${label}`, label.replace(/^v/, "")] : []),
    ...numbers.map((number) => number + ending),
  ].filter((version) => isTag(version));
}

const isReference = (tag: string | undefined, digest: string | undefined) =>
  (tag === undefined || isTag(tag)) &&
  (digest === undefined || isDigest(digest));
