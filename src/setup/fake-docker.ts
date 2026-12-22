import { labels as names, type Container, type Mount } from "./compose.ts";
import type { Host } from "./types.ts";

type Settings = {
  image?: string;
  running?: boolean;
  /** False when Compose didn't make it. Default: the start of its name */
  project?: string | false;
  file?: string;
  args?: string[];
  environment?: Record<string, string>;
  labels?: Record<string, string>;
  /** From the port inside to the one on the machine */
  ports?: Record<string, string>;
  /** The names of the networks with the container's aliases there */
  networks?: Record<string, string[]>;
  mounts?: Mount[];
};

/** A container as `docker inspect` shows it. */
export function container(
  name: string,
  {
    image = "app:1",
    running = true,
    project = name.split("-")[0]!,
    file = `/opt/${project}/compose.yaml`,
    args = [],
    environment = {},
    labels = {},
    ports = {},
    networks = {},
    mounts = [],
  }: Settings = {},
): Container {
  return {
    Id: `id-${name}`,
    Name: `/${name}`,
    Image: `sha256:${image}`,
    Args: args,
    RestartCount: 0,
    State: { Running: running, StartedAt: "2026-01-01T00:00:00Z" },
    Config: {
      Image: image,
      Cmd: args,
      Env: Object.entries(environment).map(([key, value]) => `${key}=${value}`),
      Labels: {
        ...labels,
        ...(project && {
          [names.project]: project,
          [names.service]: name.split("-")[1] ?? name,
          [names.files]: file,
          [names.folder]: file.slice(0, file.lastIndexOf("/")),
          [names.oneOff]: "False",
        }),
      },
    },
    HostConfig: {
      PortBindings: Object.fromEntries(
        Object.entries(ports).map(([port, HostPort]) => [port, [{ HostPort }]]),
      ),
    },
    Mounts: mounts,
    NetworkSettings: {
      Networks: Object.fromEntries(
        Object.entries(networks).map(([key, Aliases]) => [key, { Aliases }]),
      ),
    },
  };
}

/** Answers `docker ps`, `inspect`, `image inspect` and `cp`. `files` are the files inside every container. */
export function fakeDocker(
  containers: Container[],
  files: Record<string, string> = {},
): Host {
  const answer = (out: string) => ({ code: 0, out, error: "" });
  return {
    async run([, command, ...args]) {
      if (command === "ps") {
        const wanted = args
          .filter((_, index) => args[index - 1] === "--filter")
          .map((filter) => filter.replace("label=", "").split("="));
        const found = containers.filter(({ Config }) =>
          wanted.every(([key, value]) => {
            const label = Config.Labels?.[key!];
            return value === undefined ? label !== undefined : label === value;
          }),
        );
        return answer(found.map(({ Id }) => Id).join("\n"));
      }
      if (command === "inspect") {
        return answer(
          JSON.stringify(
            containers.filter(
              ({ Id, Name }) =>
                args.includes(Id) || args.includes(Name.slice(1)),
            ),
          ),
        );
      }
      if (command === "image") {
        const known = containers.find(({ Config }) =>
          args.includes(Config.Image),
        );
        return known
          ? answer(JSON.stringify({ Id: known.Image }))
          : { code: 1, out: "", error: "No such image" };
      }
      const path = args.at(-2)?.split(":")[1] ?? "";
      const content = files[path];
      if (command !== "cp" || content === undefined) {
        return { code: 1, out: "", error: "No such file" };
      }
      const header = Buffer.alloc(512);
      header.write(path.split("/").at(-1)!);
      header.write(
        Buffer.byteLength(content).toString(8).padStart(11, "0"),
        124,
      );
      header.write("0", 156);
      return answer(header.toString("latin1") + content);
    },
  };
}
