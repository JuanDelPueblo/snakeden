import { type Document, isMap, isScalar, parseDocument } from "yaml";
import {
  type FileInGit,
  type GitChange,
  Problem,
} from "../../../core/drivers.ts";

/** What each service ran before an update and what it runs after it. */
export type ImageSteps = Record<string, { from: string; to: string }>;

type Data = Record<string, unknown>;
const asData = (value: unknown): Data =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Data)
    : {};

const read = (text: string) => parseDocument(text, { merge: true });

/** The images that these files name, by service. As in Compose, a later file wins. */
export function imagesIn(texts: string[]): Record<string, string> {
  const found: Record<string, string> = {};
  for (const text of texts) {
    const document = read(text);
    if (document.errors.length > 0) continue;
    let services: Data;
    try {
      services = asData(asData(document.toJS()).services);
    } catch {
      continue;
    }
    for (const [name, service] of Object.entries(services)) {
      const { image } = asData(service);
      if (typeof image === "string") found[name] = image;
    }
  }
  return found;
}

/** The place of the value of `image`, if the file says it itself and in one line. */
function imageNode(document: Document.Parsed, service: string) {
  const services = isMap(document.contents)
    ? document.contents.get("services", true)
    : undefined;
  const entry = isMap(services) ? services.get(service, true) : undefined;
  const node = isMap(entry) ? entry.get("image", true) : undefined;
  return isScalar(node) && node.range ? node : undefined;
}

/**
 * Puts the old images back into the text of the files and changes nothing else. The answer also has the
 * files that name the old ones already, so that a second try gives the same.
 */
export function withOldImages(
  files: FileInGit[],
  images: ImageSteps,
): GitChange[] {
  const now = imagesIn(files.map(({ text }) => text));
  for (const [service, { from, to }] of Object.entries(images)) {
    if (now[service] !== from && now[service] !== to) {
      throw new Problem(
        `Git has another version of ${service} by now, so this update can't be taken back anymore.`,
        409,
      );
    }
  }
  const changes = files.flatMap(({ file, version, text }): GitChange[] => {
    const own = imagesIn([text]);
    const services = Object.keys(images).filter((name) =>
      [images[name]!.from, images[name]!.to].includes(own[name]!),
    );
    if (services.length === 0) return [];
    return [
      { file, seen: version, text: changeImages(text, services, images) },
    ];
  });
  if (changes.length === 0) throw unclear();
  return changes;
}

/**
 * The Compose file from the catalog with the images that kept data comes from, unless the catalog has the
 * same or newer ones. All of them or none, because the parts of an app are made for each other.
 */
export function keepImages(
  compose: string,
  kept: Record<string, string>,
): { compose: string; images: ImageSteps } | undefined {
  const steps: ImageSteps = {};
  let isNeeded = false;
  for (const [service, to] of Object.entries(imagesIn([compose]))) {
    const from = kept[service];
    if (!from || from === to) continue;
    steps[service] = { from, to };
    isNeeded ||= !isNewer(to, from);
  }
  if (!isNeeded) return undefined;
  const file = { file: "", version: "", text: compose };
  return { compose: withOldImages([file], steps)[0]!.text!, images: steps };
}

/** Whether `a` is surely a later version of the same image than `b`. */
function isNewer(a: string, b: string): boolean {
  const [name = "", tag = ""] = splitImage(a);
  const [otherName, otherTag = ""] = splitImage(b);
  // Tags such as "19-vectorchord1.5.0" can be compared only when everything but the numbers is the same.
  const shape = (text: string) => text.replace(/\d+/g, "#");
  if (name !== otherName || shape(tag) !== shape(otherTag)) return false;
  const numbers = (text: string) => (text.match(/\d+/g) ?? []).map(Number);
  const others = numbers(otherTag);
  for (const [i, number] of numbers(tag).entries()) {
    if (number !== others[i]) return number > others[i]!;
  }
  return false;
}

function splitImage(image: string): [name: string, tag: string] {
  const [plain = ""] = image.split("@");
  const [, name = plain, tag = "latest"] = /^(.*):([^:/]+)$/.exec(plain) ?? [];
  return [name, tag];
}

const unclear = () =>
  new Problem(
    "The version in the files of this app can't be changed safely. Change it in the settings of the app.",
    409,
  );

function changeImages(
  text: string,
  services: string[],
  images: ImageSteps,
): string {
  const before = read(text);
  const expected = before.toJS() as { services: Record<string, Data> };
  const edits: { start: number; end: number; image: string }[] = [];
  for (const service of services) {
    const { from } = images[service]!;
    if (expected.services[service]!.image === from) continue;
    const node = imageNode(before, service);
    if (!node) throw unclear();
    const [start, end] = node.range!;
    edits.push({ start, end, image: from });
  }
  let after = text;
  for (const { start, end, image } of edits.sort((a, b) => b.start - a.start)) {
    const [quote = ""] = /^["']/.exec(text.slice(start, end)) ?? [];
    after = after.slice(0, start) + quote + image + quote + after.slice(end);
  }
  // An anchor, a merge or a strange name could make this change more or less than was meant.
  // As JSON, because services that share an anchor would otherwise be one object and change together.
  const wanted = JSON.parse(JSON.stringify(expected)) as typeof expected;
  for (const service of services) {
    wanted.services[service]!.image = images[service]!.from;
  }
  const result = read(after);
  if (
    result.errors.length > 0 ||
    JSON.stringify(result.toJS()) !== JSON.stringify(wanted)
  ) {
    throw unclear();
  }
  return after;
}

/** For example "10.11.4", or "server 2.1, database 16.2" when the parts have different ones. */
export function versionWords(images: ImageSteps, side: "from" | "to"): string {
  const versions = Object.entries(images).map(([service, step]) => {
    const [name = "", content] = step[side].split("@");
    const tag = /:([^:/]+)$/.exec(name)?.[1] ?? "latest";
    const other = step[side === "from" ? "to" : "from"].split("@")[0];
    // Only the content differs, so the tag alone would say nothing.
    const isSame = other === name && content;
    const version = isSame
      ? `${tag} (${content.replace(/^sha256:/, "").slice(0, 8)})`
      : tag;
    return { service, version };
  });
  const [first] = versions;
  return versions.every(({ version }) => version === first?.version)
    ? (first?.version ?? "")
    : versions
        .map(({ service, version }) => `${service} ${version}`)
        .join(", ");
}
