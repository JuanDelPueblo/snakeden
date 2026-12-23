import { parseDocument, Scalar, visit } from "yaml";
import { asData, asList, type Data, isData } from "./data.ts";

// The page of the settings uses this too, so nothing here may need Bun.

/** The two files of an app that automations are in. An app without settings has an empty text. */
export type AutomationFiles = { settings: string; compose: string };

/**
 * Whether two versions of an app differ only in what runs now and then. Then the parts that run all the
 * time don't have to stop for the new one. When nobody can tell easily, the answer is no.
 */
export function differOnlyInAutomations(
  before: AutomationFiles,
  after: AutomationFiles,
): boolean {
  const old = lastingOf(before);
  return old !== undefined && old === lastingOf(after);
}

function lastingOf({ settings, compose }: AutomationFiles): string | undefined {
  // A text over several lines can hold what looks like the start of a table.
  if (/"""|'''/.test(settings)) return undefined;
  const data = spelledIn(compose);
  if (!data) return undefined;
  const { services, ...rest } = data;
  return JSON.stringify([
    linesWithoutJobs(settings),
    Object.entries(rest).filter(([key]) => !key.startsWith("x-")),
    Object.entries(asData(services)).filter(
      ([, value]) =>
        !asList(asData(value).profiles).some((one) => /^=?job$/.test(`${one}`)),
    ),
  ]);
}

/**
 * The content of a Compose file with each value as it is spelled, and "=" before those without quotes.
 * Compose reads 022 as another number than 22, and "022" as a text.
 */
function spelledIn(compose: string): Data | undefined {
  // Nobody uses these here, and they can change what everything below them means.
  if (/^%|(^|[\s[{,])!/m.test(compose)) return undefined;
  const document = parseDocument(compose, { schema: "failsafe", merge: true });
  if (document.errors.length > 0) return undefined;
  visit(document, {
    Scalar(key, node) {
      if (key === "key" || node.type !== Scalar.PLAIN) return;
      node.value = `=${node.source ?? String(node.value)}`;
    },
  });
  try {
    const data: unknown = document.toJS();
    return isData(data) ? data : undefined;
  } catch {
    // An alias without an anchor, or one that would grow without an end.
    return undefined;
  }
}

function linesWithoutJobs(settings: string): string[] {
  let isInJob = false;
  return settings.split("\n").flatMap((line) => {
    const text = line.trim();
    if (text.startsWith("[")) {
      isInJob = /^\[\[\s*(job|build)\s*\]\]/.test(text);
    }
    const said = withoutComment.exec(text)![0].trim();
    return isInJob || said === "" ? [] : [said];
  });
}

/** A "#" inside of quotes is a part of the text. */
const withoutComment = /^(?:[^"'#]|"(?:[^"\\]|\\.)*"|'[^']*')*/;
