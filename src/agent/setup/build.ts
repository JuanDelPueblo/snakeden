// What scripts/build-agent.ts writes into the program. The source code itself doesn't know it.
declare const SNAKEDEN_VERSION: string | undefined;
declare const SNAKEDEN_COMMIT: string | undefined;

const version =
  typeof SNAKEDEN_VERSION === "string" ? SNAKEDEN_VERSION : undefined;
const commit =
  typeof SNAKEDEN_COMMIT === "string" ? SNAKEDEN_COMMIT : undefined;

/** The image of the den that belongs to this program. Undefined when nobody has said it. */
export const denImage: string | undefined =
  process.env.SNAKEDEN_IMAGE ||
  (version && `ghcr.io/juandelpueblo/snakeden:${version}`) ||
  undefined;
/** The checks that belong to it. */
export const checksCommit = commit || "main";
