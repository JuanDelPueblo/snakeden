/** Longer lines are cut, because one line of several megabytes would freeze the page. */
const longestText = 4000;

/* oxlint-disable no-control-regex */
/** Anything that isn't plain text: control characters, and the ones that turn text around. */
const suspicious =
  /[\x00-\x08\x0a-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
const everySuspicious = new RegExp(suspicious.source, "g");
/** Colours, window titles, cursor movements and everything else that a terminal understands. */
const terminalCodes =
  /\x1b[\]PX^_][^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)?|(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]?|\x1b[ -/]*[0-~]?/g;
/* oxlint-enable no-control-regex */

/**
 * Turns the output of a program into plain text on one line. Nothing that is hidden in a terminal gets
 * lost: a progress bar that draws over itself shows all of its states.
 */
export function cleanText(raw: string): string {
  let text = raw;
  if (suspicious.test(text)) {
    text = text
      .replace(terminalCodes, "")
      .replace(/[\r\n]+$/, "")
      .replace(/[\r\n]+/g, " ")
      .replace(everySuspicious, "");
  }
  if (text.length <= longestText) return text;
  const rest = (text.length - longestText).toLocaleString("en");
  return `${text.slice(0, longestText)}… (${rest} more characters)`;
}

export type LogLevel = "error" | "warning";

const levels: Record<string, LogLevel> = {
  error: "error",
  err: "error",
  fatal: "error",
  critical: "error",
  crit: "error",
  panic: "error",
  emerg: "error",
  severe: "error",
  "50": "error",
  "60": "error",
  warning: "warning",
  warn: "warning",
  "40": "warning",
};
const calm = [
  "information",
  "info",
  "notice",
  "debug",
  "trace",
  "verbose",
  "log",
];
const words = [...Object.keys(levels), ...calm]
  .filter((word) => /^[a-z]/.test(word))
  .sort((a, b) => b.length - a.length)
  .join("|");

/** "ERROR" and the like, but not a part of a path or of a longer name. */
const shouted = new RegExp(`(?<![\\w/-])(${words.toUpperCase()})(?![\\w/-])`);
/** level=error, "level":50, [Error] and "error: ". */
const labelled = new RegExp(
  `(?:level|lvl|severity)["']?\\s*[=:]\\s*["']?(${words}|\\d0)\\b|\\[(${words})\\]|(?:^|[\\s\\]])(${words}):\\s`,
  "i",
);
/** "TypeError: ..." and the first line of a stack trace. */
const thrown =
  /^(?:Uncaught |Exception in |Traceback \(|(?:\w+\.)*\w*(?:Error|Exception): )/;

/**
 * Finds out whether a line reports an error. Programs write this in many ways and also use their error
 * output for ordinary messages, so only the text can tell. The first level in a line counts.
 */
export function levelOf(text: string): LogLevel | undefined {
  const start = text.slice(0, 300);
  if (thrown.test(start)) return "error";
  const [first] = [shouted.exec(start), labelled.exec(start)]
    .filter((match) => match !== null)
    .sort((a, b) => a.index - b.index);
  const word = first?.slice(1).find((group) => group !== undefined);
  return word ? levels[word.toLowerCase()] : undefined;
}

/** Finds what a person typed, as it stands. Undefined when they typed nothing. */
export function searchPattern(search: string): RegExp | undefined {
  const wanted = search.trim();
  if (!wanted) return undefined;
  return new RegExp(wanted.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
}

/** Cuts a text where the pattern matches. Every second piece is a match. */
export function splitMatches(text: string, pattern: RegExp): string[] {
  const pieces: string[] = [];
  let end = 0;
  for (const { 0: match, index } of text.matchAll(pattern)) {
    pieces.push(text.slice(end, index), match);
    end = index + match.length;
  }
  return [...pieces, text.slice(end)];
}
