import { isLocalImage } from "./source.ts";

export type Image = {
  /** With the registry in front, unless it is Docker Hub: "ghcr.io/example/app". */
  name: string;
  tag?: string;
  /** "sha256:…" */
  digest?: string;
};

export function readImage(text: string): Image {
  const [rest = "", digest] = text.split("@", 2);
  // The colon in "localhost:5000/app" belongs to the registry.
  const colon = rest.indexOf(":", rest.lastIndexOf("/") + 1);
  return {
    name: colon < 0 ? rest : rest.slice(0, colon),
    ...(colon >= 0 && { tag: rest.slice(colon + 1) }),
    ...(digest !== undefined && { digest }),
  };
}

/** What is wrong with it, or undefined when it always means the same image. */
export function whyNotExact(text: string): string | undefined {
  if (text.includes("$")) {
    return `The image ${text} has a variable in it, so Git doesn't say which version runs. Write the version itself.`;
  }
  const { name, tag, digest } = readImage(text);
  if (isLocalImage(name)) {
    return tag && tag !== "latest" && !digest
      ? undefined
      : `The image ${name} is built on the machine, and needs the version to build: a tag of its repo, the id of a commit, or 0 for a build from a folder.`;
  }
  if (digest !== undefined) {
    return /^sha256:[0-9a-f]{64}$/.test(digest)
      ? undefined
      : `The digest of the image ${name} isn't complete. Write "sha256:" and all 64 characters.`;
  }
  if (tag === undefined) {
    return `The image ${name} has no version, so Docker takes whatever is newest. Add an exact version, such as ${name}:1.2.3.`;
  }
  return isExact(tag)
    ? undefined
    : `The version "${tag}" of the image ${name} changes over time. Write an exact one, such as 1.2.3, or add the digest behind it, such as ${name}:${tag}@sha256:….`;
}

/** Two numbers with a dot, a date, or the id of a commit. "latest" and a bare "17" move on. */
const isExact = (tag: string) =>
  /\d\.\d/.test(tag) || /\d{6}/.test(tag) || /(^|-)[0-9a-f]{7,40}$/.test(tag);

/** Whether it's an image with this name, wherever it comes from. */
export const isImageOf = (image: string, name: string) =>
  readImage(image).name.split("/").at(-1) === name;
