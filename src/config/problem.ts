export type Problem = {
  /** From the top of the repo, for example "home/jellyfin/compose.yaml". */
  file: string;
  /** Undefined when it is about the file as a whole, or nobody knows it. */
  line?: number;
  /** Sentences for people: what is wrong, and what to do. */
  text: string;
  /** An app with an error must not be deployed. */
  level: "error" | "warning";
  /**
   * Set when something else may be what has to be corrected: the key of the machine, which `.sops.yaml`
   * doesn't name, or a file of another app that can't be read.
   */
  cause?: "key" | "other-file";
};

/** Adds one to a list. An error, unless it says otherwise. */
export type Report = (
  text: string,
  place?: { line?: number } & Partial<Pick<Problem, "level" | "cause">>,
) => void;

export function reportTo(problems: Problem[], file: string): Report {
  return (text, { line, level = "error", cause } = {}) =>
    problems.push({
      ...{ file, ...(line !== undefined && { line }), text, level },
      ...(cause && { cause }),
    });
}

export const hasErrors = (problems: Problem[]) =>
  problems.some(({ level }) => level === "error");
