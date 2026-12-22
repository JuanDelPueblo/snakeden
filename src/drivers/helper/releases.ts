import { readFileSync } from "node:fs";
import { join } from "node:path";
import { logError } from "../../core/log.ts";
import {
  type Architecture,
  architectures,
  type Report,
  type SignedRelease,
  signedRelease,
} from "../../helper/protocol.ts";
import { releaseText, verifyText } from "../../helper/seal.ts";

/** Finds the program that a helper can replace itself with. */
export type FindRelease = (
  helper: Pick<Report, "helperVersion" | "architecture">,
) => SignedRelease | undefined;

/** Leaves out programs without a valid signature, because a helper refuses those. */
export function readReleases(
  folder: string,
  releaseKey: string | undefined,
): FindRelease {
  const signed = new Map<Architecture, SignedRelease>();
  for (const architecture of releaseKey ? architectures : []) {
    const program = readPrograms(folder)[architecture];
    // A build without the private half of the key has no signature.
    if (!(program as { signature?: unknown } | undefined)?.signature) continue;
    try {
      const release = signedRelease(program);
      if (
        release.release.architecture === architecture &&
        verifyText(releaseKey!, releaseText(release.release), release.signature)
      ) {
        signed.set(architecture, release);
      }
    } catch (error) {
      logError(
        `The description of the helper for ${architecture} is broken`,
        error,
      );
    }
  }
  return ({ helperVersion, architecture }) => {
    const found = signed.get(architecture);
    return found && found.release.version > helperVersion ? found : undefined;
  };
}

function readPrograms(folder: string): Record<string, unknown> {
  try {
    const { programs } = Object(
      JSON.parse(readFileSync(join(folder, "releases.json"), "utf8")),
    );
    return Object(programs);
  } catch (error) {
    // The development server has no programs.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      logError("The list of helpers is broken", error);
    }
    return {};
  }
}
