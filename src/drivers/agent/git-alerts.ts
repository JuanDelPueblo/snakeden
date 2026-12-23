import type { AppsState } from "../../agent/protocol.ts";
import type { Alert } from "../../core/types.ts";
import type { Place } from "./apps.ts";
import type { Found } from "./own-alerts.ts";

type Mistake = NonNullable<AppsState["mistakes"]>[number];

/** So many are named. Whoever has corrected them sees the others. */
const mostShown = 5;
/** What only the machine with the right key can open. */
const encrypted = /\/(secrets|backup)(\.env|\/[^/]+)$/;

/**
 * What is wrong in the config repo, one alert for each app and one for the machine itself. The machine
 * installs nothing from there until it's right, and nobody else may have said so.
 */
export function aboutGit(
  { machine, repo }: Place,
  { mistakes = [], keyInGit, apps }: AppsState,
): Found[] {
  const known = new Map(apps.map(({ id, about }) => [id, about.name]));
  const own = Map.groupBy(
    // Without the key of the machine in Git, all secrets are wrong. The page of the machine says why.
    mistakes.filter(({ file, line }) => {
      if (keyInGit === "yes") return true;
      return !encrypted.test(file) && (file !== sopsFile || line !== undefined);
    }),
    (one) => {
      const app = appOf(one, machine.id);
      return app !== undefined && known.has(app) ? app : undefined;
    },
  );
  return [...own].map(([app, all]) => {
    const [first] = all;
    return {
      key: app === undefined ? "git" : `git/${app}`,
      level: "warning" as const,
      ...(app !== undefined && { appId: `${machine.id}/${app}` }),
      title: titleOf(all, app, known.get(app ?? "") ?? machine.name),
      text: textOf(
        all,
        app === undefined ? machine.id : `${machine.id}/${app}`,
      ),
      ...(repo && { link: linkTo(repo, first!) }),
    };
  });
}

const sopsFile = ".sops.yaml";

const appOf = ({ file }: Mistake, machine: string) =>
  file.startsWith(`${machine}/`) ? file.split("/")[1] : undefined;

/** A folder has no name with a dot, and is meant as a whole. */
const isFolder = (path: string) => !path.split("/").at(-1)!.includes(".");

function titleOf(all: Mistake[], app: string | undefined, name: string) {
  if (all.length > 1) return `Git has ${all.length} mistakes for ${name}`;
  const { file, line } = all[0]!;
  if (file === sopsFile) return `${name} can't use ${sopsFile}`;
  const path = file.split("/").slice(app === undefined ? 1 : 2);
  const what = isFolder(file)
    ? app === undefined && path.length > 0
      ? `The folder ${path.join("/")}`
      : "The folder"
    : path.join("/");
  return `${what} of ${name} has a mistake${line === undefined ? "" : ` in line ${line}`}`;
}

/** The title of a single one says already where it is. */
function textOf(all: Mistake[], folder: string): string {
  if (all.length === 1) return all[0]!.text;
  const lines = all
    .slice(0, mostShown)
    .map((one) => `${placeOf(one, folder)}: ${one.text}`);
  const more = all.length - lines.length;
  return [...lines, ...(more > 0 ? [`And ${more} more.`] : [])].join("\n");
}

/** For example "compose.yaml, line 12". */
export function placeOf({ file, line }: Mistake, folder: string): string {
  const path = file.startsWith(`${folder}/`)
    ? file.slice(folder.length + 1)
    : file;
  return line === undefined ? path : `${path}, line ${line}`;
}

/** Where to correct it. */
function linkTo(repo: string, { file, line }: Mistake): Alert["link"] {
  const kind = isFolder(file) ? "tree" : "blob";
  const path = file.split("/").map(encodeURIComponent).join("/");
  return {
    label: "Open on GitHub",
    url: `https://github.com/${repo}/${kind}/main/${path}${line === undefined ? "" : `#L${line}`}`,
  };
}
