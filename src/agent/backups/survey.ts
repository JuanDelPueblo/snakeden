import { lstatSync } from "node:fs";
import { join } from "node:path";
import { list, object, optional, type Shape, text, whole } from "../shape.ts";
import type { Run } from "../run.ts";
import { parseItem } from "./state.ts";
import type { Item } from "./types.ts";

const samples = 20;
const largestSample = 64 * 1024 * 1024;

/** What is in a folder, counted by somebody else than restic, and a few files by their content. */
export type Survey = {
  files: number;
  folders: number;
  others: number;
  bytes: number;
  sample: { path: string; bytes: number; sha256: string }[];
};

/** Saved with each backup, so that a restore knows what belongs to it and what it should look like. */
export type Manifest = {
  machine: string;
  item: Item;
  /** ISO date. When the data was like this. */
  at: string;
  /** The version of the app that wrote the data. */
  app?: {
    name: string;
    commit: string;
    folder: string;
    images: { service: string; image: string }[];
  };
  content: Survey;
};

const longPath = text(4096);

export const parseManifest: Shape<Manifest> = object({
  machine: text(100),
  item: parseItem,
  at: text(100),
  app: optional(
    object({
      name: text(300),
      commit: text(100),
      folder: text(100),
      images: list(object({ service: text(300), image: text(2000) }), 1000),
    }),
  ),
  content: object({
    files: whole(),
    folders: whole(),
    others: whole(),
    bytes: whole(),
    sample: list(
      object({ path: longPath, bytes: whole(), sha256: text(64) }),
      samples,
    ),
  }),
});

/** Looks at everything in a folder that nobody changes at the moment. */
export async function survey(
  run: Run,
  folder: string,
  options: { signal?: AbortSignal; sample?: number } = {},
): Promise<Survey> {
  const counts = { files: 0, folders: 0, others: 0, bytes: 0 };
  const { signal, sample = samples } = options;
  const chosen: { path: string; bytes: number }[] = [];
  let seen = 0;
  const { code, error } = await run(
    [
      ...["nice", "-n", "19", "find", folder, "-mindepth", "1"],
      ...["-printf", "%y\\t%s\\t%P\\n"],
    ],
    {
      timeoutMs: 24 * 3_600_000,
      ...(signal && { signal }),
      onLine: (line) => {
        const [, kind, size, path = ""] =
          /^([a-zD])\t(\d+)\t(.*)$/.exec(line) ?? [];
        // Restic leaves sockets out, because a program makes them anew.
        if (!kind || kind === "s") return;
        if (kind === "d") counts.folders++;
        else if (kind !== "f") counts.others++;
        else {
          const bytes = Number(size);
          counts.files++;
          counts.bytes += bytes;
          if (bytes > largestSample) return;
          // Each one gets the same chance, however many there are.
          const place = Math.floor(Math.random() * ++seen);
          if (chosen.length < sample) chosen.push({ path, bytes });
          else if (place < sample) chosen[place] = { path, bytes };
        }
      },
    },
  );
  if (code !== 0) throw new Error(`Couldn't look at ${folder}: ${error}`);
  const known: Survey["sample"] = [];
  for (const { path, bytes } of chosen) {
    const sha256 = await hashOf(join(folder, path), bytes);
    // The name can have signs that can't be shown.
    if (sha256) known.push({ path, bytes, sha256 });
  }
  return { ...counts, sample: known };
}

/** Undefined when it isn't a file of this size. */
export async function hashOf(
  path: string,
  bytes: number,
): Promise<string | undefined> {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size !== bytes) return undefined;
  const hash = new Bun.CryptoHasher("sha256");
  for await (const part of Bun.file(path).stream()) hash.update(part);
  return hash.digest("hex");
}

/** What differs, in words, or undefined when everything fits. */
export async function compare(
  wanted: Survey,
  folder: string,
  found: Survey | undefined,
): Promise<string | undefined> {
  if (found) {
    for (const [key, what] of [
      ["files", "files"],
      ["folders", "folders"],
      ["others", "links and other entries"],
      ["bytes", "bytes"],
    ] as const) {
      if (wanted[key] !== found[key]) {
        return `The backup should have ${wanted[key]} ${what}, but ${found[key]} came back.`;
      }
    }
  }
  for (const { path, bytes, sha256 } of wanted.sample) {
    if ((await hashOf(join(folder, path), bytes)) !== sha256) {
      return `The file ${path} came back with another content.`;
    }
  }
  return undefined;
}
