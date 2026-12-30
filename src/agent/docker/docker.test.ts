import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "bun";
import { lastWords, readProject } from "./compose.ts";
import { connectDocker, readStartProblem } from "./docker.ts";
import type { Docker } from "./types.ts";

let folder: string;
let server: Server<undefined> | undefined;
let docker: Docker;
const asked: string[] = [];
const commands: string[][] = [];

/** Plays the Engine API: each path with its answer. */
function serve(answers: Record<string, () => Response | object>) {
  server = Bun.serve({
    unix: join(folder, "docker.sock"),
    async fetch(request) {
      const { pathname, search } = new URL(request.url);
      const what = `${request.method} ${pathname.replace(/^\/v[\d.]+/, "")}`;
      asked.push(what + decodeURIComponent(search), await request.text());
      const answer = answers[what]?.();
      if (answer instanceof Response) return answer;
      return answer
        ? Response.json(answer)
        : Response.json({ message: "No such thing" }, { status: 404 });
    },
  });
}

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "docker-"));
  asked.length = 0;
  commands.length = 0;
  docker = connectDocker({
    builderFolder: join(folder, "builder"),
    run: async (command) => {
      commands.push(command);
      return { code: 0, out: "{}", error: "" };
    },
    ...{ socket: join(folder, "docker.sock"), emptyFolder: folder },
    ...{ mark: "MARK=1", path: "/bin", home: "/root" },
  });
});
afterEach(async () => {
  await server?.stop(true);
  rmSync(folder, { recursive: true });
});

const inspected = (more: object = {}) => ({
  ...{ Id: "a1", Name: "/films-web-1", RestartCount: 2 },
  State: {
    ...{ Status: "running", ExitCode: 0, Health: { Status: "healthy" } },
    StartedAt: "2026-12-22T10:00:00.123456789Z",
  },
  Config: {
    Image: "films:1",
    Labels: {
      "com.docker.compose.project": "films",
      "com.docker.compose.service": "web",
      "com.docker.compose.oneoff": "False",
      "org.opencontainers.image.version": "1.2.3",
    },
  },
  HostConfig: { RestartPolicy: { Name: "unless-stopped" } },
  NetworkSettings: {
    Networks: { proxy: { DNSNames: ["films"], IPAddress: "172.18.0.2" } },
  },
  ...more,
});

test("reads the containers of an app", async () => {
  serve({
    "GET /containers/json": () => [{ Id: "a1" }, { Id: "gone" }],
    "GET /containers/a1/json": () => inspected(),
  });
  expect(await docker.containers("films")).toEqual([
    {
      ...{ id: "a1", name: "films-web-1", project: "films", service: "web" },
      ...{ isOneOff: false, image: "films:1", version: "1.2.3" },
      ...{ state: "running", health: "healthy", exitCode: 0, restarts: 2 },
      ...{
        restart: "unless-stopped",
        startedAt: "2026-12-22T10:00:00.123Z",
      },
      networks: [{ network: "proxy", names: ["films"], address: "172.18.0.2" }],
    },
  ]);
  expect(asked[0]).toBe(
    'GET /containers/json?all=true&filters={"label":["com.docker.compose.project=films"]}',
  );
});

test("Docker reports an unavailable host address as a start failure", async () => {
  serve({
    "GET /containers/json": () => [{ Id: "a1" }],
    "GET /containers/a1/json": () =>
      inspected({
        State: {
          Status: "exited",
          ExitCode: 128,
          Error: "failed to bind host port: cannot assign requested address",
        },
      }),
  });
  expect(await docker.containers("films")).toMatchObject([
    { restart: "unless-stopped", state: "exited", failure: "start" },
  ]);
});

test("a service that ran out of memory was not stopped on request", async () => {
  serve({
    "GET /containers/json": () => [{ Id: "a1" }],
    "GET /containers/a1/json": () =>
      inspected({
        State: { Status: "exited", ExitCode: 137, OOMKilled: true },
        HostConfig: { RestartPolicy: { Name: "on-failure" } },
      }),
  });
  expect(await docker.containers("films")).toMatchObject([
    { restart: "on-failure", failure: "memory", exitCode: 137 },
  ]);
});

test("tells which app has changed, and when it has missed something", async () => {
  const event = (Action: string, project?: string) =>
    `${JSON.stringify({ Action, Actor: { Attributes: project ? { "com.docker.compose.project": project } : {} } })}\n`;
  const text =
    event("start", "films") +
    event("exec_start: wget", "films") +
    event("die") +
    event("die", "wiki");
  serve({ "GET /events": () => new Response(text) });
  const told: (string | undefined)[] = [];
  await docker.events((app) => told.push(app), new AbortController().signal);
  expect(told).toEqual([undefined, "films", "wiki"]);
});

const proxy = {
  ...{ name: "proxy", subnet: "192.0.2.0/24", gateway: "192.0.2.1" },
  range: "192.0.2.128/25",
};
const made =
  '{"Name":"proxy","Driver":"bridge","IPAM":{"Driver":"default","Config":[{"Subnet":"192.0.2.0/24","Gateway":"192.0.2.1","IPRange":"192.0.2.128/25"}]}}';

test("makes a network only once, even when others make it too", async () => {
  serve({
    "POST /networks/create": () =>
      Response.json({ message: "it exists" }, { status: 409 }),
  });
  expect(await docker.ensureNetwork(proxy)).toBe(true);
  expect(asked[3]).toBe(made);
});

test("makes a network with other addresses anew, unless something uses it", async () => {
  let users: object[] = [{ Id: "a1" }];
  let Subnet = "192.0.2.0/25";
  serve({
    "GET /networks/proxy": () => ({
      IPAM: {
        Config: [{ Subnet, Gateway: "192.0.2.1", IPRange: "192.0.2.128/25" }],
      },
    }),
    "GET /containers/json": () => users,
    "DELETE /networks/proxy": () => new Response(null, { status: 204 }),
    "POST /networks/create": () => ({ Id: "b" }),
  });
  expect(await docker.ensureNetwork(proxy)).toBe(false);
  expect(asked.filter((one) => /^(POST|DELETE)/.test(one))).toEqual([]);
  users = [];
  expect(await docker.ensureNetwork(proxy)).toBe(true);
  expect(asked).toContain("DELETE /networks/proxy");
  expect(asked.at(-1)).toBe(made);
  asked.length = 0;
  Subnet = "192.0.2.0/24";
  expect(await docker.ensureNetwork(proxy)).toBe(true);
  expect(asked).toHaveLength(2);
});

test("an image that is used stays, and other problems are told", async () => {
  let status = 409;
  serve({
    "DELETE /images/films:1": () =>
      Response.json({ message: "no way" }, { status }),
  });
  await docker.removeImage("films:1");
  status = 500;
  await expect(docker.removeImage("films:1")).rejects.toThrow("no way");
  await server!.stop(true);
  await expect(docker.names()).rejects.toThrow("Docker doesn't answer");
});

test("finds the processes of the containers that run", async () => {
  serve({
    "GET /containers/json": () => [
      { Id: "a1", Labels: { "com.docker.compose.project": "films" } },
    ],
    "GET /containers/a1/json": () =>
      inspected({ State: { Status: "running", ExitCode: 0, Pid: 42 } }),
    "GET /containers/b2/json": () =>
      inspected({ State: { Status: "exited", ExitCode: 0, Pid: 0 } }),
  });
  expect(await docker.listRunning()).toEqual([{ id: "a1", project: "films" }]);
  expect(asked[0]).toContain('"status":["running"]');
  expect(await docker.pidOf("a1")).toBe(42);
  expect(await docker.pidOf("b2")).toBeUndefined();
  expect(await docker.pidOf("gone")).toBeUndefined();
});

test("stops an app with its automations, and says when something stays", async () => {
  const labels = inspected().Config.Labels;
  const oneOff = { ...labels, "com.docker.compose.oneoff": "True" };
  let isOneOff = true;
  serve({
    "GET /containers/json": () => [{ Id: "a1" }],
    "GET /containers/a1/json": () =>
      inspected({
        Config: { Image: "films:1", Labels: isOneOff ? oneOff : labels },
      }),
    "POST /containers/a1/stop": () => {
      isOneOff = false;
      return new Response(null, { status: 304 });
    },
    "DELETE /containers/a1": () => new Response(null, { status: 204 }),
  });
  await expect(docker.down("films")).rejects.toThrow(
    "films-web-1 doesn't stop.",
  );
  expect(commands).toEqual([
    [
      ...["env", "--ignore-environment", `--chdir=${folder}`, "PATH=/bin"],
      ...["HOME=/root", "LC_ALL=C"],
      ...[`DOCKER_HOST=unix://${join(folder, "docker.sock")}`, "MARK=1"],
      ...["docker", "compose", "--ansi", "never", "--project-name", "films"],
      ...["down", "--remove-orphans"],
    ],
  ]);
});

test("reads what Compose makes of a file", () => {
  const project = readProject({
    name: "films",
    volumes: { data: {} },
    configs: { a: { file: "/x/a" }, b: { content: "b" } },
    services: {
      web: {
        ...{ image: "films:1", user: "1000", tmpfs: ["/run:size=1m"] },
        ...{ container_name: "films", deploy: { replicas: 0 } },
        depends_on: { setup: { condition: "service_completed_successfully" } },
        volumes: [{ type: "volume", source: "data", target: "/data" }],
        ports: [
          { target: 80, published: "8080", protocol: "tcp" },
          { target: 5000, published: "5000-5001", protocol: "udp" },
          { target: 90 },
        ],
      },
      setup: { build: { context: "." }, restart: "no", profiles: ["job"] },
    },
  });
  expect(project).toEqual({
    ...{ name: "films", volumes: ["data"], files: ["/x/a"] },
    services: [
      {
        ...{ name: "web", image: "films:1", builds: false, profiles: [] },
        ...{ copies: 0, isAwaitedToEnd: false, containerName: "films" },
        user: "1000",
        mounts: [
          { type: "volume", source: "data", target: "/data", readOnly: false },
          { type: "tmpfs", target: "/run", readOnly: false },
        ],
        ports: [
          { port: 8080, protocol: "tcp" },
          { port: 5000, protocol: "udp" },
          { port: 5001, protocol: "udp" },
        ],
      },
      {
        ...{ name: "setup", builds: true, restart: "no", profiles: ["job"] },
        ...{ copies: 1, isAwaitedToEnd: true, mounts: [], ports: [] },
      },
    ],
  });
});

test("keeps only the last thing that Compose said", () => {
  const error = `time="2026" level=warning msg="The \\"A\\" variable is not set"
 Container films-web-1 Creating
Error response from daemon: Conflict. The name is taken

`;
  expect(lastWords(error)).toBe("Conflict. The name is taken");
  expect(lastWords("")).toBe("");
});

test("finds in Docker's words what a person can do something about", () => {
  const network =
    "failed to set up container networking: driver failed programming external connectivity on endpoint web (27): ";
  expect(
    readStartProblem(
      `${network}failed to bind host port 0.0.0.0:443/tcp: address already in use`,
    ),
  ).toEqual({ is: "port-in-use", at: "0.0.0.0:443" });
  expect(
    readStartProblem(
      `${network}failed to bind host port 192.0.2.7:53/udp: cannot assign requested address`,
    ),
  ).toEqual({ is: "no-address", at: "192.0.2.7:53" });
  expect(
    readStartProblem(
      'error gathering device information while adding custom device "/dev/dri": no such file or directory',
    ),
  ).toEqual({ is: "no-device", at: "/dev/dri" });
  expect(readStartProblem("something else")).toBeUndefined();
});
