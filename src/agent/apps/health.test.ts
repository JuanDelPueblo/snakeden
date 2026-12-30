import { expect, test } from "bun:test";
import type { Container, Docker } from "../docker/types.ts";
import {
  defaultTiming,
  isStoppedByHand,
  judge,
  needsStart,
  stateOf,
  waitUntilHealthy,
} from "./health.ts";
import type { Version } from "./state.ts";
import { testTraefik } from "./test-machine.ts";

const container = (more: Partial<Container> = {}): Container => ({
  ...{ id: "1", name: "films-web-1", project: "films", service: "web" },
  ...{ isOneOff: false, image: "films:1", state: "running", exitCode: 0 },
  ...{ restarts: 0, restart: "unless-stopped", networks: [] },
  startedAt: new Date(Date.now() - 60_000).toISOString(),
  ...more,
});
const service = (
  name: string,
  role: Version["services"][number]["role"] = "service",
) => ({ name, role, image: "films:1" });
const says = (
  containers: Container[],
  { role, passed = 0 }: { role?: "once"; passed?: number } = {},
) => judge([service("web", role)], containers, passed, defaultTiming);

test("an app is healthy when all that should run does", () => {
  const services = [
    ...[service("web"), service("setup", "once"), service("clean", "job")],
  ];
  const setup = container({
    ...{ service: "setup", state: "exited", restart: "no" },
  });
  const web = container();
  const judgeAll = (containers: Container[]) =>
    judge(services, containers, 0, defaultTiming);
  expect(judgeAll([web, setup])).toEqual({ is: "good" });
  expect(judgeAll([web])).toEqual({
    ...{ is: "waiting", why: "setup doesn't start." },
  });
  // A second copy that doesn't run counts too.
  const sick = container({ health: "unhealthy" });
  expect(judgeAll([web, sick, setup]).is).toBe("waiting");
});

test("waits for what can still become good, and not for the rest", () => {
  const justNow = new Date().toISOString();
  expect(says([container({ startedAt: justNow })]).is).toBe("waiting");
  const healthy = container({ startedAt: justNow, health: "healthy" });
  expect(says([healthy]).is).toBe("good");
  expect(says([container({ health: "starting" })]).is).toBe("waiting");

  const crashing = container({ state: "restarting", restarts: 9, exitCode: 2 });
  expect(says([crashing]).is).toBe("waiting");
  expect(says([crashing], { passed: 100_000 })).toEqual({
    is: "bad",
    why: "web exited repeatedly, most recently with exit code 2.",
  });
  const gone = { state: "exited", restart: "no" } as const;
  expect(says([container(gone)]).is).toBe("bad");
  expect(says([container(gone)], { role: "once" }).is).toBe("good");
  const failed = container({ ...gone, exitCode: 3 });
  expect(says([failed], { role: "once" })).toEqual({
    ...{ is: "bad", why: "web ended with exit code 3." },
  });
});

test("a failed start needs repair even if Docker normally restarts the service", () => {
  for (const state of ["created", "exited"] as const) {
    const failed = container({ state, failure: "start", exitCode: 128 });
    expect(needsStart([service("web", "once")], [failed])).toBe(true);
    expect(says([failed]).is).toBe("bad");
    expect(says([failed], { role: "once" }).is).toBe("bad");
    expect(stateOf(service("web"), [failed]).state).toBe("failed");
  }
  const killed = container({
    state: "exited",
    failure: "memory",
    exitCode: 137,
  });
  expect(says([killed]).is).toBe("waiting");
  expect(needsStart([service("web")], [killed])).toBe(false);
  const restarting = container({ state: "restarting", failure: "start" });
  expect(needsStart([service("web")], [restarting])).toBe(false);
  expect(says([restarting]).is).toBe("waiting");
});

test("a start that failed says what is in the way", () => {
  const why = (startProblem?: Container["startProblem"]) => {
    const failed = container({ state: "created", failure: "start" });
    const verdict = says([
      { ...failed, ...(startProblem && { startProblem }) },
    ]);
    return "why" in verdict ? verdict.why : "";
  };
  expect(why({ is: "port-in-use", at: "0.0.0.0:443" })).toStartWith(
    "Another program on this machine uses port 443, and web needs it.",
  );
  expect(why({ is: "port-in-use", at: "[::]:443" })).toContain("port 443,");
  expect(why({ is: "no-address", at: "192.0.2.7:53" })).toStartWith(
    "This machine doesn't have the address 192.0.2.7, and web listens on it.",
  );
  expect(why({ is: "no-device", at: "/dev/dri" })).toStartWith(
    "This machine has no /dev/dri, and web needs it.",
  );
  expect(why()).toStartWith("Docker couldn't start web.");
});

test("a service in its first seconds hasn't necessarily crashed", () => {
  const startedAt = new Date().toISOString();
  expect(says([container({ startedAt })])).toEqual({
    is: "waiting",
    why: "web hasn't run long enough to confirm it started.",
  });
  expect(says([container({ startedAt, restarts: 3 })])).toEqual({
    is: "waiting",
    why: "web exited repeatedly.",
  });
});

test("tells a stop by hand from a problem", () => {
  const stopped = container({ state: "exited", exitCode: 137 });
  const setup = container({ service: "setup", restart: "no" });
  expect(isStoppedByHand([stopped, setup])).toBe(true);
  expect(isStoppedByHand([stopped, container()])).toBe(false);
  expect(isStoppedByHand([{ ...stopped, failure: "start" }])).toBe(false);
  expect(isStoppedByHand([{ ...stopped, failure: "memory" }])).toBe(false);
  expect(isStoppedByHand([setup])).toBe(false);
  const onFailure = container({ restart: "on-failure", state: "exited" });
  expect(isStoppedByHand([onFailure, setup])).toBe(true);
  expect(isStoppedByHand([{ ...onFailure, exitCode: 143 }])).toBe(true);
  expect(isStoppedByHand([{ ...onFailure, exitCode: 1 }])).toBe(false);
  expect(isStoppedByHand([])).toBe(false);
});

test("the worst container counts for its service", () => {
  const all = [container(), container({ health: "unhealthy" })];
  expect(stateOf(service("web"), all)).toMatchObject({ state: "unhealthy" });
  expect(stateOf(service("web"), [])).toEqual({ state: "stopped" });
  const run = container({ service: "clean", isOneOff: true });
  expect(stateOf(service("clean", "job"), [run])).toEqual({ state: "running" });
  expect(stateOf(service("clean"), [run])).toEqual({ state: "stopped" });
});

test("an address that begins to answer and never ends is an answer", async () => {
  let requested = false;
  using traefik = await testTraefik((_, response) => {
    requested = true;
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.flushHeaders();
  });
  const docker = { containers: async () => [container()] } as unknown as Docker;
  const version = {
    services: [service("web")],
    addresses: [{ host: "films.example.com", path: "/events" }],
  } as unknown as Version;
  const started = performance.now();
  await waitUntilHealthy(docker, "films", version, traefik, defaultTiming);
  expect(requested).toBe(true);
  expect(performance.now() - started).toBeLessThan(2_000);
});
