import { spawn } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { constants } from "node:os";
import { isName } from "../../config/files.ts";
import { layoutOf } from "../apps/layout.ts";
import { renderGroupOf, timeZoneOf } from "../apps/machine.ts";
import { projectOf } from "../apps/prepare.ts";
import { AgentProblem } from "../system.ts";

/** These only look. */
const harmless = [
  ...["config", "events", "images", "logs", "ls", "port", "ps", "stats"],
  ...["top", "version", "volumes", "wait"],
];

/**
 * What to run for `snakeden compose`: Docker Compose with the files, secrets and variables with which the
 * app was installed. It reads them itself, so it also works when nothing else does.
 */
export function composeCommand(
  { root, machine, environment }: ComposeOptions,
  app: string,
  command: string[],
): string[] {
  const layout = layoutOf(root);
  const paths = isName(app) ? layout.app(app) : undefined;
  if (!paths || !existsSync(paths.folder)) {
    throw new AgentProblem(`${app} isn't installed on this machine.`);
  }
  const renderGroup = renderGroupOf();
  const variables = {
    TZ: timeZoneOf(),
    MACHINE: machine,
    ...(renderGroup !== undefined && { RENDER_GROUP: renderGroup }),
  };
  const project = projectOf(
    { layout, variables },
    ...([app, paths.folder, paths.secrets] as const),
  );
  mkdirSync(layout.empty, { recursive: true, mode: 0o700 });
  const { PATH = "/usr/sbin:/usr/bin:/sbin:/bin", TERM } = environment;
  return [
    // As the engine does it: Compose prefers what is in its environment to the file with the secrets.
    ...["env", "--ignore-environment", `--chdir=${layout.empty}`],
    ...[`PATH=${PATH}`, "HOME=/root", ...(TERM ? [`TERM=${TERM}`] : [])],
    ...["DOCKER_HOST=unix:///var/run/docker.sock"],
    ...Object.entries(project.variables).map((one) => one.join("=")),
    ...["docker", "compose", "--project-name", app],
    ...["--project-directory", project.folder, "--file", project.file],
    ...["--env-file", project.envFile, ...command],
  ];
}

type ComposeOptions = {
  root: string;
  machine: string;
  environment: Record<string, string | undefined>;
};

/** Runs Compose in this terminal, and answers with its exit code. */
export function runCompose(
  options: ComposeOptions,
  app: string,
  command: string[],
): Promise<number> {
  const [program = "", ...rest] = composeCommand(options, app, command);
  const verb = command.find((one) => !one.startsWith("-"));
  if (verb && !harmless.includes(verb)) {
    console.error(
      "SnakeDen doesn't know about changes that you make this way. The next update or restart undoes them.",
    );
  }
  // Ctrl+C is for Compose, which ends in its own way.
  process.on("SIGINT", () => {});
  return new Promise((resolve, reject) => {
    const child = spawn(program, rest, { stdio: "inherit" });
    child.once("error", reject);
    child.once("close", (code, signal) =>
      resolve(code ?? 128 + (signal ? constants.signals[signal] : 0)),
    );
  });
}
