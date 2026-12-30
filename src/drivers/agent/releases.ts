import { readFileSync } from "node:fs";
import { join } from "node:path";
import { logError } from "../../core/log.ts";
import {
  type Architecture,
  architectures,
  type Report,
  type SignedRelease,
  signedRelease,
} from "../../agent/protocol.ts";
import { releaseText, verifyText } from "../../agent/seal.ts";

/** Finds the program that an agent can replace itself with. */
export type FindRelease = (
  agent: Pick<Report, "agentVersion" | "architecture">,
) => SignedRelease | undefined;

export type FindNewest = (
  agent: Pick<Report, "agentVersion" | "architecture">,
) => number | undefined;

/** Leaves out programs without a valid signature, because an agent refuses those. */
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
        `The description of the agent for ${architecture} is broken`,
        error,
      );
    }
  }
  return ({ agentVersion, architecture }) => {
    const found = signed.get(architecture);
    return found && found.release.version > agentVersion ? found : undefined;
  };
}

/** The version of the program that comes with this den, when it's newer. A person who installs it decides whether to trust it. */
export function readNewest(folder: string): FindNewest {
  const programs = readPrograms(folder);
  return ({ agentVersion, architecture }) => {
    const { release } = Object(programs[architecture]) as {
      release?: { version?: unknown };
    };
    const version = Number(release?.version);
    return version > agentVersion ? version : undefined;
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
      logError("The list of agents is broken", error);
    }
    return {};
  }
}
