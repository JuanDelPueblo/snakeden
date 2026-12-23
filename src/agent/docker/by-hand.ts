import type { Run } from "../run.ts";
import type { Project } from "./types.ts";

// What needs no Engine API: setup runs before the service does, and a person at a terminal wants Compose itself.

/** Whether Docker and Compose are there and answer. */
export async function isDockerThere(run: Run): Promise<boolean> {
  try {
    for (const command of [["compose", "version"], ["info"]]) {
      if ((await run(["docker", ...command])).code !== 0) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** The end of what the first container of a project has said. Nothing when it can't be read. */
export async function lastLogOf(run: Run, project: string): Promise<string> {
  try {
    const label = `label=com.docker.compose.project=${project}`;
    const found = await run(["docker", "ps", "--quiet", "--filter", label]);
    const [id] = found.out.trim().split("\n");
    if (found.code !== 0 || !id || !/^[0-9a-f]+$/.test(id)) return "";
    const { out, error } = await run([
      ...["docker", "logs", "--timestamps", "--tail", "500", id],
    ]);
    return `${out}\n${error}`;
  } catch {
    return "";
  }
}

/** Compose for a person at a terminal, with the files and secrets of an app. */
export function composeByHand(
  project: Project,
  command: string[],
  {
    emptyFolder,
    environment: { PATH = "/usr/sbin:/usr/bin:/sbin:/bin", TERM },
  }: {
    emptyFolder: string;
    environment: Record<string, string | undefined>;
  },
): string[] {
  return [
    // As the engine does it: Compose prefers what is in its environment to the file with the secrets.
    ...["env", "--ignore-environment", `--chdir=${emptyFolder}`],
    ...[`PATH=${PATH}`, "HOME=/root", ...(TERM ? [`TERM=${TERM}`] : [])],
    ...["DOCKER_HOST=unix:///var/run/docker.sock"],
    ...Object.entries(project.variables).map((one) => one.join("=")),
    ...["docker", "compose", "--project-name", project.name],
    ...["--project-directory", project.folder, "--file", project.file],
    ...["--env-file", project.envFile, ...command],
  ];
}
