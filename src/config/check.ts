import { checkRepo } from "./check-repo.ts";
import { hasErrors, type Problem } from "./problem.ts";
import { readFolder } from "./read-folder.ts";

const usage = `Checks a config repo.

  bun src/config/check.ts [folder] [--secrets-can-wait]

--secrets-can-wait  A secret that is still missing is only a warning.`;

/** Prints the problems, and returns whether the repo can be used as it is. */
export async function check(options: string[]): Promise<boolean> {
  const flags = options.filter((one) => one.startsWith("-"));
  const [folder = ".", ...more] = options.filter((one) => !flags.includes(one));
  if (more.length > 0 || flags.some((one) => one !== "--secrets-can-wait")) {
    console.error(usage);
    return false;
  }
  const problems = checkRepo(await readFolder(folder), {
    secretsCanWait: flags.length > 0,
  });
  for (const problem of problems) console.log(describe(problem));
  const errors = problems.filter(({ level }) => level === "error").length;
  if (problems.length === 0) console.log("Everything is fine.");
  else {
    console.log(
      `\n${count(errors, "error")}, ${count(problems.length - errors, "warning")}.`,
    );
  }
  return !hasErrors(problems);
}

function describe({ file, line, text, level }: Problem): string {
  // GitHub shows these next to the line in a pull request.
  if (process.env.GITHUB_ACTIONS === "true") {
    const place =
      line === undefined ? `file=${file}` : `file=${file},line=${line}`;
    return `::${level} ${place}::${text}`;
  }
  const place = line === undefined ? file : `${file}:${line}`;
  return `${place}\n  ${level === "warning" ? "Warning: " : ""}${text}`;
}

const count = (number: number, word: string) =>
  `${number} ${word}${number === 1 ? "" : "s"}`;

if (import.meta.main) {
  process.exit((await check(process.argv.slice(2))) ? 0 : 1);
}
