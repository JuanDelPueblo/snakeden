import { compareVersions } from "../core/system-version.ts";
import type { Run } from "./run.ts";
import { object, optional, text, list } from "./shape.ts";

const quickMs = 2 * 60_000;

/** One version of the system, as the registry describes it. */
export type Published = {
  digest: string;
  version?: string;
  /** ISO dates */
  builtAt?: string;
  /**
   * When the newest version was built that closed a serious security hole. The build takes it over from one
   * version to the next, so it counts however many a machine has skipped.
   */
  securityAt?: string;
  /** For example "2.4.5-1". */
  zfs?: string;
};

/** What is before the tag or the digest of an image. */
export const repositoryOf = (image: string) =>
  image.replace(/@.*$/, "").replace(/:[^/:]*$/, "");
export const hasDigest = (image: string) => image.includes("@");

/** One version for each day, such as "20261222", and "20261222.1" for another on the same day. */
const dated = /^20\d\d(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])(\.\d{1,3})?$/;
export const isDated = (version: string) => dated.test(version);

const parseImage = object({
  Digest: text(200, /^[a-z0-9]+:[0-9a-f]{32,}$/),
  Created: optional(text(100)),
});
const parseTags = object({ Tags: list(text(200), 100_000) });

/** Asks the registry about one version. `image` has a tag or a digest. */
export async function inspectImage(run: Run, image: string) {
  const answer = await ask(run, ["inspect", "--no-tags", `docker://${image}`]);
  const { Digest: digest, Created } = parseImage(answer);
  const found = (answer as { Labels?: unknown }).Labels;
  const labels = (found ?? {}) as Record<string, unknown>;
  const label = (name: string) => {
    const value = labels[name];
    return typeof value === "string" && value.length <= 100 ? value : undefined;
  };
  const version = label("org.opencontainers.image.version");
  const builtAt = dateOf(label("org.opencontainers.image.created") ?? Created);
  const securityAt = dateOf(label("org.snakeden.security"));
  const zfs = label("org.snakeden.zfs");
  const published: Published = {
    digest,
    ...(version && { version }),
    ...(builtAt && { builtAt }),
    ...(securityAt && { securityAt }),
    ...(zfs && { zfs }),
  };
  return published;
}

/** All versions with a date, newest first. */
export async function listVersions(
  run: Run,
  repository: string,
): Promise<string[]> {
  const answer = await ask(run, ["list-tags", `docker://${repository}`]);
  return parseTags(answer).Tags.filter(isDated).toSorted(compareVersions);
}

async function ask(run: Run, command: string[]): Promise<unknown> {
  const { code, out, error } = await run(["skopeo", ...command], {
    timeoutMs: quickMs,
  });
  if (code !== 0) throw new Error(error.trim() || "skopeo failed.");
  return JSON.parse(out);
}

/** In the spelling that the den knows. */
export function dateOf(text: string | undefined): string | undefined {
  const time = Date.parse(text ?? "");
  return Number.isNaN(time) ? undefined : new Date(time).toISOString();
}
