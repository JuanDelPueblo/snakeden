import { asData, asList, readYaml } from "./data.ts";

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
  const yaml = readYaml(compose);
  if ("mistake" in yaml) return undefined;
  const { services, ...rest } = yaml.data;
  return JSON.stringify([
    linesWithoutJobs(settings),
    Object.entries(rest).filter(([key]) => !key.startsWith("x-")),
    Object.entries(asData(services)).filter(
      ([, value]) => !asList(asData(value).profiles).includes("job"),
    ),
  ]);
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
