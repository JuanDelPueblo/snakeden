export type Problem = {
  /** From the top of the repo, for example "home/jellyfin/compose.yaml". */
  file: string;
  /** Undefined when it is about the file as a whole, or the file is TOML. */
  line?: number;
  /** Sentences for people: what is wrong, and what to do. */
  text: string;
  /** An app with an error must not be deployed. */
  level: "error" | "warning";
};

/** Adds one to a list. An error, unless it says otherwise. */
export type Report = (
  text: string,
  place?: { line?: number; level?: Problem["level"] },
) => void;

export function reportTo(problems: Problem[], file: string): Report {
  return (text, { line, level = "error" } = {}) =>
    problems.push({ file, ...(line !== undefined && { line }), text, level });
}

export const hasErrors = (problems: Problem[]) =>
  problems.some(({ level }) => level === "error");
