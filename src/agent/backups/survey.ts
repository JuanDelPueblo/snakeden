import { list, object, optional, type Shape, text, whole } from "../shape.ts";
import type { Run } from "../run.ts";
import { parseItem } from "./state.ts";
import type { Item } from "./types.ts";

/** What is in a folder. The sizes tell when a repair has taken something out of a file. */
export type Survey = {
  files: number;
  folders: number;
  others: number;
  bytes: number;
};

/** Saved with each backup, so that a restore knows what belongs to it and how much it should be. */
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
  content: Survey & {
    /** What it takes on the disk. Files with holes take less than their size. */
    diskBytes: number;
  };
};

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
    diskBytes: whole(),
  }),
});

/** Counts what is in a folder that nobody changes at the moment, by the program `find`. */
export async function survey(
  run: Run,
  folder: string,
  signal?: AbortSignal,
): Promise<Manifest["content"] & { problem?: string }> {
  const counts = { files: 0, folders: 0, others: 0, bytes: 0 };
  let blocks = 0;
  const { code } = await run(
    [
      ...["nice", "-n", "19", "find", folder, "-mindepth", "1"],
      // Without the names, which can have any sign in them.
      ...["-printf", "%y %s %b\\n"],
    ],
    {
      timeoutMs: 24 * 3_600_000,
      ...(signal && { signal }),
      onLine: (line) => {
        const [, kind, size, taken] = /^(\w) (\d+) (\d+)$/.exec(line) ?? [];
        // Restic leaves sockets out, because a program makes them anew.
        if (!kind || kind === "s") return;
        blocks += Number(taken);
        if (kind === "d") counts.folders++;
        else if (kind !== "f") counts.others++;
        else {
          counts.files++;
          counts.bytes += Number(size);
        }
      },
    },
  );
  return {
    ...counts,
    diskBytes: blocks * 512,
    ...(code !== 0 && { problem: "Some folders couldn't be read." }),
  };
}

/** What differs, in words, or undefined when everything fits. */
export function compare(wanted: Survey, found: Survey): string | undefined {
  for (const [key, what] of [
    ["files", "files"],
    ["folders", "folders"],
    ["others", "links and other entries"],
    ["bytes", "bytes"],
  ] as const) {
    if (wanted[key] === found[key]) continue;
    return found[key] < wanted[key]
      ? `Only ${found[key]} of ${wanted[key]} ${what} are there.`
      : `${wanted[key]} ${what} were expected, but ${found[key]} are there.`;
  }
  return undefined;
}
