import type {
  AppsState,
  Mistake,
  ReportedApp,
  RepoMistake,
} from "../../agent/protocol.ts";
import type { MistakeInGit } from "../../core/types.ts";
import type { Place } from "./apps.ts";
import type { Found } from "./own-alerts.ts";

/** With more apps, one alert says it for all of them, because they surely have one reason. */
const mostApps = 5;
/** What only the machine with the right key can open. */
const encrypted = /\/(secrets|backup)(\.env|\/[^/]+)$/;

/**
 * What keeps an app from being installed as Git has it now, so what somebody has to correct there. The
 * machine has found it out with the same checks as before an install. What follows from something else
 * isn't in it: a key that Git doesn't have yet, or a file of another app that can't be read.
 */
export function mistakesOf(
  place: Place,
  { changes }: ReportedApp,
  { keyInGit }: Pick<AppsState, "keyInGit">,
): MistakeInGit[] {
  const own = changes?.mistakes?.filter(
    ({ cause }) =>
      cause !== "other-file" && (cause !== "key" || keyInGit === "yes"),
  );
  return (own ?? []).map((one) => describe(place, one, `${idOf(place)}/`));
}

/** What keeps the machine from taking over its own settings. */
export const mistakesOfMachine = (
  place: Place,
  { mistakes = [] }: Pick<AppsState, "mistakes">,
): MistakeInGit[] =>
  mistakes
    .filter(({ stopsMachine }) => stopsMachine)
    .map((one) => describe(place, one, `${idOf(place)}/`));

/** Everything else, as notes for the page of the changes. Nothing waits for it, so nobody is called. */
export function notesOf(
  place: Place,
  { mistakes = [], keyInGit, apps }: AppsState,
): string[] {
  // The change of such an app has its mistakes next to it.
  const told = apps
    .filter(({ changes }) => changes && changes.problems.length > 0)
    .map(({ id }) => `${idOf(place)}/${id}`);
  const isTold = ({ file }: RepoMistake) =>
    told.some((folder) => file === folder || file.startsWith(`${folder}/`));
  // The page of the machine says that its key is missing.
  const isKnown = ({ file, cause, kind }: RepoMistake) =>
    keyInGit !== "yes" &&
    (cause === "key" ||
      (kind === "missing" && (file === sopsFile || encrypted.test(file))));
  return mistakes
    .filter((one) => !one.stopsMachine && one.cause !== "other-file")
    .filter((one) => !isTold(one) && !isKnown(one))
    .map((one) => {
      const { path, line, text } = describe(place, one, `${idOf(place)}/`);
      return `${path}${line === undefined ? "" : `, line ${line}`}: ${text}`;
    });
}

/** One alert for each app that is refused, and one for the machine. Their pages have the details. */
export function aboutGit(place: Place, state: AppsState): Found[] {
  const level = "warning" as const;
  const { machine } = place;
  const own = mistakesOfMachine(place, state);
  const apps = state.apps.flatMap((app) => {
    const all = mistakesOf(place, app, state);
    if (all.length === 0) return [];
    const { name } = app.about;
    const appId = `${idOf(place)}/${app.id}`;
    const title = titleOf(all, name);
    return [{ key: `git/${app.id}`, level, appId, title }];
  });
  return [
    ...(own.length > 0
      ? [{ key: "git", level, title: titleOf(own, machine.name) }]
      : []),
    ...(apps.length > mostApps
      ? [
          {
            ...{ key: "git/many", level, isAboutGit: true as const },
            title: `${apps.length} apps for ${machine.name} have mistakes in Git`,
          },
        ]
      : apps),
  ];
}

const sopsFile = ".sops.yaml";
const idOf = ({ machine }: Place) => machine.id;

function titleOf(all: MistakeInGit[], name: string): string {
  const [first] = all;
  if (all.length > 1) return `Git has ${all.length} mistakes for ${name}`;
  const { path, line, kind } = first!;
  const file = path.split("/").slice(1).join("/") || path;
  if (kind === "missing") return `${file} of ${name} is missing in Git`;
  if (kind === "folder") return `The folder of ${name} in Git has a mistake`;
  const where = line === undefined ? "" : ` in line ${line}`;
  return `${file} of ${name} has a mistake${where}`;
}

/** The path begins below the folder of the machine. */
function describe(
  { repo }: Place,
  { file, line, text, kind }: Mistake,
  above: string,
): MistakeInGit {
  return {
    path: file.startsWith(above) ? file.slice(above.length) : file,
    ...(line !== undefined && { line }),
    text,
    ...(kind && { kind }),
    ...(repo && { url: urlOf(repo, { file, line, kind }) }),
  };
}

/** Where to correct it. Of a file that isn't there, that is its folder. */
function urlOf(
  repo: string,
  { file, line, kind }: Pick<Mistake, "file" | "line" | "kind">,
): string {
  const parts = file.split("/").map(encodeURIComponent);
  const path = (kind === "missing" ? parts.slice(0, -1) : parts).join("/");
  const view = kind ? "tree" : "blob";
  const anchor = line === undefined || kind ? "" : `#L${line}`;
  return `https://github.com/${repo}/${view}/main/${path}${anchor}`;
}
