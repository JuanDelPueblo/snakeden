import { expect, spyOn, test } from "bun:test";
import { contentId } from "../../core/content-id.ts";
import {
  type DriverUpdate,
  type NewVersion,
  Problem,
} from "../../core/drivers.ts";
import { makeCertificate } from "../truenas/fake-certificates.ts";
import { connect } from "./api.ts";
import type { KnownApp } from "./apps.ts";
import { changeApp, installVersion } from "./changes.ts";
import { findUndeployed } from "./files.ts";
import { komodoDriver } from "./index.ts";

/** What the driver reports first when the server at KOMODO_URL answers everything like this. */
async function firstReport(answer: (() => Response) | Bun.Server<undefined>) {
  using server =
    typeof answer === "function"
      ? Bun.serve({ port: 0, fetch: answer })
      : answer;
  const stop = new AbortController();
  const { promise, resolve } = Promise.withResolvers<unknown>();
  const run = komodoDriver({
    url: server.url.href,
    key: "K_1",
    secret: "S_1",
    machines: [],
  }).run(resolve, stop.signal);
  const update = await promise;
  stop.abort();
  await run;
  return update;
}

const failed = (problem: string) => ({
  connection: { state: "failed", problem: expect.stringContaining(problem) },
});

test("an old Komodo is named as the problem", async () => {
  expect(await firstReport(() => Response.json({ version: "2.0.0" }))) //
    .toEqual(failed("Komodo 2.0.0 is too old"));
  // Komodo 1 has other addresses for its requests.
  expect(await firstReport(() => new Response("", { status: 404 }))) //
    .toEqual(failed("There is no Komodo 2.3 or later at this address."));
});

test("a login page in front of Komodo isn't taken for a wrong key", async () => {
  expect(
    await firstReport(() => new Response("Log in", { status: 403 })),
  ).toEqual(failed("Something in front of Komodo asks for a login."));
  expect(
    await firstReport(() =>
      Response.json({ error: "Invalid", trace: [] }, { status: 401 }),
    ),
  ).toEqual(failed("Komodo doesn't accept the key."));
});

test("a certificate that isn't trusted isn't called silence", async () => {
  const authority = makeCertificate({ authority: true });
  for (const { cert, key } of [
    makeCertificate(),
    makeCertificate({ signedBy: authority }),
  ]) {
    using server = Bun.serve({
      port: 0,
      tls: { cert, key },
      fetch: () => Response.json({}),
    });
    expect(await firstReport(server)).toEqual(
      failed("The certificate of Komodo isn't trusted."),
    );
  }
});

/** A Komodo that answers with what `replies` says about a request, and with "no such thing" otherwise. */
function fakeKomodo(replies: Record<string, () => unknown>) {
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      const name = new URL(request.url).pathname.split("/").at(-1)!;
      const reply = replies[name];
      return reply
        ? Promise.try(reply).then(
            (answer) =>
              answer instanceof Response ? answer : Response.json(answer),
            () => new Response("Busy", { status: 503 }),
          )
        : Response.json({ error: "No such thing", trace: [] }, { status: 404 });
    },
  });
  return { server, client: connect(server.url.href, "K_1", "S_1") };
}

const app = (more: Partial<KnownApp> = {}) =>
  ({
    name: "Jellyfin",
    komodoName: "jellyfin",
    source: "stack",
    actions: ["restart"],
    containers: [{ name: "jellyfin", service: "jellyfin" }],
    services: [],
    ...more,
  }) as unknown as KnownApp;
const progress = { step: () => {} };
const done = {
  _id: { $oid: "1" },
  status: "Complete",
  success: true,
  logs: [],
};

test("an answer that can't be understood isn't called silence, and is logged", async () => {
  const log = spyOn(console, "error").mockImplementation(() => {});
  expect(await firstReport(() => Response.json({ surprise: true }))).toEqual(
    failed("Komodo gave an answer that SnakeDen doesn't understand."),
  );
  expect(log).toHaveBeenCalled();
  log.mockRestore();
});

test("a change whose answer got lost isn't called failed", async () => {
  const { server, client } = fakeKomodo({
    RestartStack: () => server.stop(true),
  });
  const change = () => changeApp(client, app(), "restart", progress);
  await expect(change()).rejects.toThrow("Check the result");
  // Now nobody even takes the request, so it is certain that nothing happens.
  await expect(change()).rejects.toThrow("Komodo doesn't answer.");
});

test("a change that Komodo doesn't answer is called back, so that it can't run later", async () => {
  const gone = Promise.withResolvers<void>();
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      request.signal.addEventListener("abort", () => gone.resolve());
      return new Promise<Response>(() => {});
    },
  });
  const limit = spyOn(AbortSignal, "timeout").mockImplementation(() => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    return controller.signal;
  });
  const client = connect(server.url.href, "K_1", "S_1");
  await expect(changeApp(client, app(), "restart", progress)).rejects.toThrow(
    "Komodo stopped answering. Check the result",
  );
  await gone.promise;
  limit.mockRestore();
  await server.stop(true);
});

test("nothing gets into Git while Komodo couldn't do the rest", async () => {
  let accepted = 0;
  const version = {
    files: ["example/homelab@main:films/compose.yaml"],
    images: { jellyfin: "jellyfin/jellyfin:10.11.5" },
    accept: async () => void accepted++,
    arrived: () => {},
  };
  const config = { run_directory: "films" };
  const info = { repo: "example/homelab", branch: "main" };
  const stack = {
    name: "jellyfin",
    info: { ...info, git_provider: "github.com" },
  };
  const { server, client } = fakeKomodo({
    ListStacks: () => [stack],
    GetStack: () => ({ name: "jellyfin", config }),
    GetRepo: () => ({ name: "apps", config: { commit: "abc" } }),
    RefreshStackCache: () => ({}),
  });
  const install = (more: Partial<KnownApp> = {}) =>
    installVersion(
      client,
      { name: "Example/Homelab" },
      app({ actions: ["restart", "update"], ...more }),
      version,
      progress,
    );
  // Komodo itself, for example, whose update would leave it down.
  await expect(install({ actions: ["restart"] })).rejects.toThrow(
    "can't be updated right now",
  );
  await expect(install({ komodoName: "other" })).rejects.toThrow(
    "isn't made from this file",
  );
  for (const change of [
    () => Object.assign(config, { run_directory: "series" }),
    () => Object.assign(config, { run_directory: "films", commit: "abc" }),
    () => Object.assign(config, { commit: "", file_paths: ["other.yaml"] }),
    () => {
      Object.assign(config, { file_paths: [] });
      Object.assign(stack.info, { branch: "test" });
    },
    () => {
      Object.assign(config, { linked_repo: "r1" });
      Object.assign(stack.info, { branch: "main" });
    },
  ]) {
    change();
    await expect(install()).rejects.toThrow("isn't made from this file");
  }
  await server.stop(true);
  await expect(install()).rejects.toThrow("Komodo doesn't answer.");
  expect(accepted).toBe(0);
});

test("an update stops when Git has more for the app than the person saw", async () => {
  const repo = { name: "example/homelab" };
  const compose = (version: string, more = "") =>
    `services:\n  jellyfin:\n    image: jellyfin:${version}\n${more}`;
  const change = "    privileged: true\n";
  const inGit = { path: "compose.yaml", contents: "" };
  const info = {
    deployed_contents: [{ path: "compose.yaml", contents: compose("1.0") }],
    remote_contents: [inGit],
    latest_services: [{ service_name: "jellyfin", image: "jellyfin:1.1" }],
  };
  const stack = {
    name: "jellyfin",
    info: {
      repo: repo.name,
      branch: "main",
      git_provider: "github.com",
    },
  };
  let refreshed = 0;
  const { server, client } = fakeKomodo({
    ListStacks: () => [stack],
    RefreshStackCache: () => ({ refreshed: ++refreshed }),
    GetStack: () => ({ name: "jellyfin", config: {}, info }),
    PullStack: () => ({
      ...done,
      success: false,
      logs: [{ success: false, stderr: "Downloading", stdout: "" }],
    }),
  });
  /** What Git has before and after the merge, and what the person knew of. */
  async function install(before: string, after: string, undeployed?: string) {
    inGit.contents = before;
    let accepted = false;
    const problem = await installVersion(
      client,
      repo,
      app({ actions: ["update"] }),
      {
        files: ["example/homelab@main:compose.yaml"],
        images: { jellyfin: "jellyfin:1.1" },
        undeployed,
        accept: async () => {
          expect(refreshed).toBeGreaterThan(0);
          accepted = true;
          inGit.contents = after;
        },
        arrived: () => {},
      },
      progress,
    ).catch((error: Error) => error.message);
    return { accepted, problem };
  }
  const more = expect.stringContaining("Git has other changes for Jellyfin");
  const goesOn = {
    accepted: true,
    problem: expect.stringContaining("Downloading"),
  };

  expect(await install(compose("1.0"), compose("1.1"))).toEqual(goesOn);
  expect(await install(compose("1.0", change), "")).toEqual({
    accepted: false,
    problem: more,
  });
  inGit.contents = compose("1.0", change);
  const { id } = findUndeployed(repo, stack.info, {}, info as object)!;
  expect(
    await install(compose("1.0", change), compose("1.1", change), id),
  ).toEqual(goesOn);
  // It came between the look and the merge.
  expect(await install(compose("1.0"), compose("1.1", change))).toEqual({
    accepted: true,
    problem: more,
  });
  // A try before this one has merged it already.
  expect(await install(compose("1.1"), compose("1.1"))).toEqual(goesOn);
  await server.stop(true);
});

test("new settings are started only from a commit that has them, and only as the person saw them", async () => {
  const repo = { name: "example/homelab" };
  const file = "example/homelab@main:compose.yaml";
  const compose = (value: string) =>
    `services:\n  jellyfin:\n    image: jellyfin:1.0\n    environment:\n      A: ${value}\n`;
  const inGit = { path: "compose.yaml", contents: "" };
  const info = {
    deployed_contents: [{ path: "compose.yaml", contents: compose("old") }],
    remote_contents: [inGit],
    latest_hash: "",
    deployed_hash: "",
  };
  const stack = {
    name: "jellyfin",
    info: { repo: repo.name, branch: "main", git_provider: "github.com" },
  };
  let deployWorks = true;
  /** What a Komodo with an old copy of the repository starts, and how often it does. */
  let ownCopy = "";
  let staleStarts = Infinity;
  let deploys = 0;
  const { server, client } = fakeKomodo({
    ListStacks: () => [stack],
    RefreshStackCache: () => ({}),
    GetStack: () => ({ name: "jellyfin", config: {}, info }),
    DeployStack: () => {
      const isStale = ownCopy !== "" && ++deploys <= staleStarts;
      if (deployWorks)
        info.deployed_hash = isStale ? ownCopy : info.latest_hash;
      const log = { success: false, stderr: "Address in use", stdout: "" };
      return { ...done, success: deployWorks, logs: [log] };
    },
  });
  type Side = [hash: string, contents: string];
  async function install(
    [before, after]: [Side, Side],
    more: {
      known?: string;
      app?: Partial<KnownApp>;
      findIn?: NonNullable<NewVersion["settings"]>["findIn"];
    } = {},
  ) {
    [info.latest_hash, inGit.contents] = before;
    info.deployed_hash = "0000000";
    const calls: unknown[] = [];
    const steps: string[] = [];
    const problem = await installVersion(
      client,
      repo,
      // It is down, so it offers no update. The new settings may be what it needs.
      app({ actions: ["start"], canDeploy: true, ...more.app }),
      {
        files: [file],
        images: {},
        undeployed: more.known,
        settings: {
          contents: { [file]: contentId(compose("new")) },
          findIn:
            more.findIn ??
            (async (commit) =>
              commit === "aaaaaaa"
                ? "exact"
                : commit === "bbbbbbb"
                  ? "older"
                  : undefined),
        },
        accept: async (runs) => {
          calls.push(`accept ${runs}`);
          [info.latest_hash, inGit.contents] = after;
        },
        arrived: () => calls.push("arrived"),
      },
      { step: (title) => steps.push(title) },
    ).catch((error: Error) => error.message);
    return { calls, problem, steps };
  }
  const old: Side = ["0000000", compose("old")];
  const saved: Side = ["aaaaaaa", compose("new")];
  const accepted = "accept 0000000";
  const works = { calls: [accepted, "arrived"], problem: undefined };

  expect(await install([old, saved])).toEqual({
    ...works,
    steps: [
      "Waiting until the new settings arrive",
      "Starting it with the new settings",
      "Checking that it's healthy",
    ],
  });
  // A try before this one, perhaps of the den before a restart, has saved them already.
  expect(await install([saved, saved])).toMatchObject(works);
  // Another commit came at once, for another app.
  expect(await install([old, ["bbbbbbb", compose("new")]])) //
    .toMatchObject(works);
  // Komodo shows a secret that it knows only by its name.
  const hidden: Side = ["aaaaaaa", compose("<NAME>")];
  expect(await install([old, hidden])).toMatchObject(works);
  expect(await install([hidden, hidden])).toMatchObject(works);

  const more = expect.stringContaining("Git has other changes for Jellyfin");
  // Nobody has seen what else waits in the file.
  expect(await install([["1111111", compose("other")], saved])) //
    .toMatchObject({ calls: [], problem: more });
  inGit.contents = compose("other");
  const { id } = findUndeployed(repo, stack.info, {}, info as object)!;
  expect(
    await install([["1111111", compose("other")], saved], { known: id }),
  ).toMatchObject(works);
  // Komodo says this when it can't reach Git. What else is there would show only after the save.
  const lost = { path: "Failed at: Git Fetch", contents: "fatal: not found" };
  Object.assign(info, { remote_errors: [lost] });
  expect(await install([old, saved])).toMatchObject({
    calls: [],
    problem: expect.stringContaining("fatal: not found"),
  });
  Object.assign(info, { remote_errors: [] });
  // Someone changed the same file right after it.
  expect(await install([old, ["bbbbbbb", compose("newer")]])).toMatchObject({
    calls: [accepted],
    problem: more,
  });

  // GitHub is what doesn't answer, so nobody has to look at Komodo.
  const newest: Side = ["bbbbbbb", compose("new")];
  const refusal = new Problem("GitHub doesn't accept the token.");
  expect(
    await install([old, newest], { findIn: () => Promise.reject(refusal) }),
  ).toMatchObject({
    calls: [accepted],
    problem:
      "Git has the new settings, but Jellyfin isn't using them yet. GitHub doesn't accept the token.",
  });
  // It stops answering only after the start.
  let questions = 0;
  expect(
    await install([old, newest], {
      findIn: async () => {
        if (++questions === 1) return "older";
        throw refusal;
      },
    }),
  ).toMatchObject({
    calls: [accepted],
    problem:
      "Jellyfin has started, but nobody can tell yet if it uses the new settings. GitHub doesn't accept the token.",
  });

  deployWorks = false;
  expect(await install([old, saved])).toMatchObject({
    calls: [accepted],
    problem:
      "Git has the new settings, but Jellyfin isn't using them yet. Address in use",
  });
  deployWorks = true;
  ownCopy = "1111111";
  const realSleep = Bun.sleep;
  const sleep = spyOn(Bun, "sleep").mockImplementation(() => realSleep(1));
  expect(await install([old, saved])).toMatchObject({
    calls: [accepted],
    problem: expect.stringContaining("Komodo started it with older ones"),
  });
  expect(deploys).toBe(2);
  // It uses its copy only for a few seconds, so the second start brings the settings.
  staleStarts = 1;
  deploys = 0;
  expect(await install([old, saved])).toMatchObject(works);
  expect(deploys).toBe(2);
  // Someone changed the file before that second start, and nobody has seen it.
  deploys = 0;
  sleep.mockImplementation(async (ms) => {
    if (ms === 6000) [info.latest_hash, inGit.contents] = ["bbbbbbb", "a: b"];
    await realSleep(1);
  });
  expect(await install([old, saved])).toMatchObject({
    calls: [accepted],
    problem: more,
  });
  expect(deploys).toBe(1);
  sleep.mockRestore();
  expect(
    await install([old, saved], { app: { canDeploy: false } }),
  ).toMatchObject({
    calls: [],
    problem: expect.stringContaining("can't be updated right now"),
  });
  await server.stop(true);
});

test("a change that worked stays one when Komodo has a problem right after it", async () => {
  const problem = () => {
    throw new Error("Busy");
  };
  const { server, client } = fakeKomodo({
    RestartStack: () => done,
    ListStackServices: problem,
  });
  await changeApp(client, app(), "restart", progress);
  await server.stop(true);

  // The first answers after Komodo's own restart can be errors.
  let asked = 0;
  const restarting = fakeKomodo({
    RestartStack: () => done,
    GetServerState: () => (asked++ === 0 ? problem() : { status: "Ok" }),
  });
  const komodo = app({ runsKomodo: true });
  const realSleep = Bun.sleep;
  // Shortens the second between two looks, but not the time that Komodo has for an answer.
  const sleep = spyOn(Bun, "sleep").mockImplementation((ms) =>
    realSleep(ms === 1000 ? 1 : ms),
  );
  await changeApp(restarting.client, komodo, "restart", progress);
  sleep.mockRestore();
  expect(asked).toBe(2);
  await restarting.server.stop(true);
});

test("an app that cuts off its own machine for a moment has still restarted", async () => {
  let looks = 0;
  const server = Bun.serve({
    port: 0,
    routes: {
      "/execute/RestartStack": () => Response.json(done),
      "/read/ListStackServices": () =>
        Response.json([{ container: { name: "vpn" } }]),
      // Komodo 2.4. Before that, the status was 500.
      "/read/InspectContainer": () => {
        looks++;
        const error =
          "Cannot inspect container: Server 'home' is not reachable";
        return Response.json({ error, trace: [] }, { status: 409 });
      },
    },
  });
  const client = connect(server.url.href, "K_1", "S_1");
  const realSleep = Bun.sleep;
  const sleep = spyOn(Bun, "sleep").mockImplementation(() => realSleep(1));
  await changeApp(client, app(), "restart", progress);
  sleep.mockRestore();
  expect(looks).toBe(3);
  await server.stop(true);
});

test("Komodo can restart behind a proxy that says 404 in the meantime", async () => {
  const asked: Record<string, number> = {};
  const replies: Record<string, unknown> = {
    RestartStack: { ...done, status: "InProgress" },
    GetUpdate: {
      ...done,
      success: false,
      logs: [{ stage: "Komodo shutdown", success: false }],
    },
    GetServerState: { status: "Ok" },
  };
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      const name = new URL(request.url).pathname.split("/").at(-1)!;
      asked[name] = (asked[name] ?? 0) + 1;
      // Traefik has no route to a container that is gone.
      return name !== "RestartStack" && asked[name] === 1
        ? new Response("404 page not found\n", { status: 404 })
        : Response.json(replies[name]);
    },
  });
  const client = connect(server.url.href, "K_1", "S_1");
  await changeApp(client, app({ runsKomodo: true }), "restart", progress);
  expect(asked).toEqual({ RestartStack: 1, GetUpdate: 2, GetServerState: 2 });
  await server.stop(true);
});

test("a paused app starts again, although Docker refuses to start it", async () => {
  const asked: string[] = [];
  const answer = (name: string) => () => {
    asked.push(name);
    return done;
  };
  const { server, client } = fakeKomodo({
    UnpauseStack: answer("UnpauseStack"),
    StartStack: answer("StartStack"),
  });
  const name = "jellyfin";
  const container = { name, service: name, paused: true };
  const paused = app({ actions: ["start"], containers: [container] });
  await changeApp(client, paused, "start", progress);
  expect(asked).toEqual(["UnpauseStack", "StartStack"]);
  await server.stop(true);
});

test("an app whose last start failed starts from Git, and not with what it was given then", async () => {
  const asked: string[] = [];
  const answer = (name: string) => () => {
    asked.push(name);
    return done;
  };
  const { server, client } = fakeKomodo({
    DeployStack: answer("DeployStack"),
    StartStack: answer("StartStack"),
  });
  const name = "jellyfin";
  const container = { name, service: name, paused: false };
  const failed = app({
    actions: ["start"],
    containers: [container],
    startInstalls: true,
  });
  await changeApp(client, failed, "start", progress);
  expect(asked).toEqual(["DeployStack"]);
  await server.stop(true);
});

test("an app isn't called started while a part of it has no container", async () => {
  // Compose starts the containers that exist and calls that a success.
  const { server, client } = fakeKomodo({
    StartStack: () => done,
    ListStackServices: () => [],
  });
  const services = [{ name: "jellyfin" }, { name: "database" }];
  const partial = app({
    actions: ["start"],
    services: services as KnownApp["services"],
  });
  await expect(changeApp(client, partial, "start", progress)).rejects.toThrow(
    "A part of Jellyfin is missing: database. Update the app to bring it back.",
  );
  await server.stop(true);
});

test("config that can't be applied names the reason, not the number of a record", async () => {
  const id = "6b2a0979a9e3643582f265ba";
  const failed = (stderr: string) => ({
    ...done,
    success: false,
    logs: [{ stage: "", success: false, stdout: "", stderr }],
  });
  const { server } = fakeKomodo({
    RefreshResourceSyncPending: () => ({ name: "home", info: {} }),
    RunSync: () =>
      failed(`ERROR: failed to deploy Stack 'a' | see update ${id}`),
    GetUpdate: () => failed("Error: port is already in use"),
  });
  const driver = komodoDriver({
    url: server.url.href,
    key: "K_1",
    secret: "S_1",
    machines: [],
  });
  await expect(driver.applyConfig("home", undefined, progress)).rejects.toThrow(
    /^port is already in use$/,
  );
  await server.stop(true);
});

test("config is applied only as the person saw it", async () => {
  let newest: string | undefined;
  let applied = 0;
  const { server } = fakeKomodo({
    RefreshResourceSyncPending: () => ({
      name: "home-config",
      info: { pending_hash: newest },
    }),
    RunSync: () => {
      applied++;
      return done;
    },
  });
  const driver = komodoDriver({
    url: server.url.href,
    key: "K_1",
    secret: "S_1",
    machines: [],
  });
  const apply = (commit?: string) =>
    driver.applyConfig("home-config", commit, progress);

  newest = "bbbbbbb";
  for (const seen of ["aaaaaaa", undefined]) {
    await expect(apply(seen)).rejects.toThrow("Git has newer changes.");
  }
  expect(applied).toBe(0);
  await apply("bbbbbbb");
  expect(applied).toBe(1);
  // A config that isn't in Git has no commit.
  newest = undefined;
  await apply();
  expect(applied).toBe(2);
  await server.stop(true);
});

/** Everything that the driver reads, for a homelab that has nothing. */
const emptyKomodo: Record<string, () => unknown> = {
  GetVersion: () => ({ version: "2.4.0" }),
  ListAlerts: () => ({ alerts: [] }),
  ...Object.fromEntries(
    [
      "ListServers",
      "ListStacks",
      "ListAllStackServices",
      "ListDeployments",
      "ListAllContainers",
      "ListProcedures",
      "ListActions",
      "ListFullProcedures",
      "ListFullActions",
      "ListFullResourceSyncs",
    ].map((name) => [name, () => []]),
  ),
};

test("the end of an automation shows even when Komodo sends no news about it", async () => {
  let state = "Running";
  const { server } = fakeKomodo({
    ...emptyKomodo,
    ListProcedures: () => [
      { id: "1", name: "nightly", template: false, info: { state } },
    ],
    ListFullProcedures: () => [
      { _id: { $oid: "1" }, name: "nightly", config: { stages: [] } },
    ],
  });
  const stop = new AbortController();
  const ended = Promise.withResolvers<void>();
  const run = komodoDriver(
    { url: server.url.href, key: "K_1", secret: "S_1", machines: [] },
    50,
  ).run(({ automations: [nightly] = [] }) => {
    if (nightly?.running) state = "Ok";
    else if (nightly) ended.resolve();
  }, stop.signal);
  await ended.promise;
  stop.abort();
  await run;
  await server.stop(true);
});

test("a machine doesn't seem offline while it connects to a Komodo that has just restarted", async () => {
  let state = "Ok";
  let isDown = false;
  const { server } = fakeKomodo({
    ...emptyKomodo,
    GetVersion: () => {
      isDown = false;
      return { version: "2.4.0" };
    },
    ListServers: () => {
      if (isDown) throw new Error("Restarting");
      return [{ id: "1", name: "home", info: { state } }];
    },
  });
  const stop = new AbortController();
  const connections: unknown[] = [];
  const online: unknown[] = [];
  const run = komodoDriver(
    {
      url: server.url.href,
      key: "K_1",
      secret: "S_1",
      machines: [{ id: "home", name: "Home", komodoServer: "home" }],
    },
    50,
  ).run(({ connection, machines }) => {
    connections.push(connection?.state);
    if (machines) online.push(machines[0]?.online);
  }, stop.signal);
  const until = async (check: () => boolean) => {
    while (!check()) await Bun.sleep(10);
  };

  await until(() => online.length > 0);
  isDown = true;
  state = "NotOk";
  await until(() => connections.includes("failed"));
  const before = online.length;
  await until(() => connections.at(-1) === "connected");
  expect(online).toHaveLength(before);
  state = "Ok";
  await until(() => online.length > before);
  expect(online).not.toContain(false);
  stop.abort();
  await run;
  await server.stop(true);
});

test("config isn't applied while nobody can tell what is new in Git", async () => {
  let applied = 0;
  const { server } = fakeKomodo({
    // Komodo forgets the commit when it can't reach Git. Its next try may find a newer one.
    RefreshResourceSyncPending: () => ({
      name: "home",
      info: {
        remote_errors: [{ contents: "fatal: unable to access the repo" }],
        pending_error: "Remote resources have errors. Cannot compute diffs.",
      },
    }),
    RunSync: () => {
      applied++;
      return done;
    },
  });
  const driver = komodoDriver({
    url: server.url.href,
    key: "K_1",
    secret: "S_1",
    machines: [],
  });
  await expect(driver.applyConfig("home", "aaaaaaa", progress)).rejects.toThrow(
    "The config couldn't be read. fatal: unable to access the repo",
  );
  expect(applied).toBe(0);
  await server.stop(true);
});

test("a removal that nobody has seen isn't applied, even without a new commit", async () => {
  const update = (type: string, name: string, data: object) => ({
    target: { type: "Stack", id: name },
    data: { type, data },
  });
  const seen = update("Create", "jellyfin", {
    name: "jellyfin",
    proposed: `[[stack]]\nname = "jellyfin"`,
  });
  // Someone made this app in Komodo after its last look, and Git doesn't have it.
  const unseen = update("Delete", "paperless", {
    current: `[[stack]]\nname = "paperless"`,
  });
  let updates = [seen];
  const source = () => ({
    name: "home",
    info: { pending_hash: "aaaaaaa", resource_updates: updates },
  });
  let applied = 0;
  const { server } = fakeKomodo({
    ...emptyKomodo,
    ListFullResourceSyncs: () => [source()],
    RefreshResourceSyncPending: () => {
      updates = [seen, unseen];
      return source();
    },
    RunSync: () => {
      applied++;
      return done;
    },
  });
  const stop = new AbortController();
  let shown = 0;
  const driver = komodoDriver({
    url: server.url.href,
    key: "K_1",
    secret: "S_1",
    machines: [],
  });
  const run = driver.run(({ configSources }) => {
    if (configSources) shown = configSources[0]!.changes.length;
  }, stop.signal);
  const until = async (count: number) => {
    while (shown !== count) await Bun.sleep(5);
  };
  const apply = () => driver.applyConfig("home", "aaaaaaa", progress);

  await until(1);
  await expect(apply()).rejects.toThrow("There are other changes by now.");
  expect(applied).toBe(0);
  await until(2);
  await apply();
  expect(applied).toBe(1);
  stop.abort();
  await run;
  await server.stop(true);
});

test("a change that works brings a lost connection back at once", async () => {
  let isDown = true;
  const { server } = fakeKomodo({
    ...emptyKomodo,
    GetVersion: () => {
      if (isDown) throw new Error("Restarting");
      return { version: "2.4.0" };
    },
    RefreshResourceSyncPending: () => ({}),
  });
  const stop = new AbortController();
  const states: (string | undefined)[] = [];
  const driver = komodoDriver({
    url: server.url.href,
    key: "K_1",
    secret: "S_1",
    machines: [],
  });
  const run = driver.run(({ connection }) => {
    states.push(connection?.state);
  }, stop.signal);
  const until = async (check: () => boolean) => {
    while (!check()) await Bun.sleep(5);
  };
  // The next try is two seconds away then.
  await until(() => states.length === 2);
  isDown = false;
  const start = performance.now();
  await driver.checkConfig("home");
  await until(() => states.at(-1) === "connected");
  expect(performance.now() - start).toBeLessThan(1000);
  stop.abort();
  await run;
  await server.stop(true);
});

test("a name that arrives late also reaches the config changes", async () => {
  const late = Promise.withResolvers<void>();
  const container = {
    id: "c1",
    name: "paperless",
    server_id: "1",
    state: "running",
    status: "Up 2 hours",
  };
  const { server } = fakeKomodo({
    ...emptyKomodo,
    ListServers: () => [{ id: "1", name: "home", info: { state: "Ok" } }],
    ListAllContainers: () => [container],
    ListStacks: () => [
      {
        id: "s1",
        name: "paperless",
        info: { state: "running", server_id: "1", swarm_id: "", services: [] },
      },
    ],
    ListAllStackServices: () => [
      { stack_id: "s1", service: "paperless", image: "paperless", container },
    ],
    InspectContainer: () =>
      late.promise.then(() => ({
        Id: "c1",
        Config: { Labels: { "homepage.name": "Paperless-ngx" } },
      })),
    ListFullResourceSyncs: () => [
      {
        name: "home",
        info: {
          pending_deploys: [{ target: { type: "Stack", id: "paperless" } }],
        },
      },
    ],
  });
  const stop = new AbortController();
  const titles: (string | undefined)[] = [];
  // Shortens the time that the den waits before it shows the apps without their details.
  const realSleep = Bun.sleep;
  const sleep = spyOn(Bun, "sleep").mockImplementation((ms) =>
    realSleep(ms === 9000 ? 50 : ms),
  );
  const run = komodoDriver({
    url: server.url.href,
    key: "K_1",
    secret: "S_1",
    machines: [{ id: "home", name: "Home", komodoServer: "home" }],
  }).run(({ configSources }) => {
    if (!configSources) return;
    titles.push(configSources[0]?.changes[0]?.title);
    late.resolve();
  }, stop.signal);
  while (!titles.at(-1)?.startsWith("Paperless-ngx")) await Bun.sleep(20);
  expect(titles[0]).toStartWith("Paperless starts");
  sleep.mockRestore();
  stop.abort();
  await run;
  await server.stop(true);
});

test("a clock that is set back doesn't stop the reading", async () => {
  let reads = 0;
  const { server } = fakeKomodo({
    ...emptyKomodo,
    // While a machine is away, the next look comes after the short interval.
    ListServers: () => {
      reads++;
      return [{ id: "1", name: "home", info: { state: "NotOk" } }];
    },
  });
  const stop = new AbortController();
  const first = Promise.withResolvers<unknown>();
  const machines = [{ id: "home", name: "Home", komodoServer: "home" }];
  const run = komodoDriver(
    { url: server.url.href, key: "K_1", secret: "S_1", machines },
    50,
  ).run(first.resolve, stop.signal);
  expect(await first.promise).toMatchObject({
    connection: { state: "connected" },
  });
  // The closed websocket asks for one more read right away.
  await Bun.sleep(400);
  const before = reads;
  const realNow = Date.now;
  const clock = spyOn(Date, "now").mockImplementation(
    () => realNow() - 3_600_000,
  );
  await Bun.sleep(150);
  clock.mockRestore();
  // One look was planned before the clock changed.
  expect(reads).toBeGreaterThan(before + 1);
  stop.abort();
  await run;
  await server.stop(true);
});

/** Makes every pause short, so that a test doesn't wait for a real app. */
function withoutPauses() {
  const realSleep = Bun.sleep;
  return spyOn(Bun, "sleep").mockImplementation(() => realSleep(1));
}
const page = () =>
  new Response("<html>Back soon</html>", {
    headers: { "Content-Type": "text/html" },
  });

test("a web page in place of an answer doesn't end a change that goes on", async () => {
  const sleep = withoutPauses();
  let asked = 0;
  const { server, client } = fakeKomodo({
    RestartStack: () => ({ ...done, status: "InProgress" }),
    GetUpdate: () => (++asked === 1 ? page() : done),
    ListStackServices: () => [{ container: { name: "jellyfin" } }],
    // The restart itself has worked by then.
    InspectContainer: page,
  });
  await changeApp(client, app(), "restart", progress);
  expect(asked).toBe(2);
  await server.stop(true);
  sleep.mockRestore();
});

test("a change whose answer was cut off isn't called failed", async () => {
  const listener = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      data(socket) {
        socket.write(
          'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 500\r\n\r\n{"_id":',
        );
        socket.end();
      },
    },
  });
  const client = connect(`http://127.0.0.1:${listener.port}`, "K_1", "S_1");
  await expect(changeApp(client, app(), "restart", progress)).rejects.toThrow(
    "Komodo stopped answering. Check the result",
  );
  listener.stop(true);
});

test("a lost answer doesn't pass for a healthy app", async () => {
  const sleep = withoutPauses();
  let looks = 0;
  let lists = 0;
  const busy = () => {
    throw new Error("Busy");
  };
  const image = "jellyfin:2";
  const { server, client } = fakeKomodo({
    ListStacks: () => [
      {
        name: "jellyfin",
        info: { repo: "e/h", branch: "main", git_provider: "github.com" },
      },
    ],
    RefreshStackCache: () => ({}),
    GetStack: () => ({
      name: "jellyfin",
      config: {},
      info: { latest_services: [{ service_name: "jellyfin", image }] },
    }),
    PullStack: () => done,
    DeployStack: () => done,
    ListStackServices: () =>
      ++lists % 2 === 1
        ? busy()
        : [{ service: "jellyfin", container: { name: "jellyfin" } }],
    InspectContainer: () => {
      looks++;
      if (looks === 6 || looks === 8) return busy();
      const Status = looks > 9 ? "unhealthy" : "starting";
      return {
        Config: { Image: image },
        State: { Status: "running", Health: { Status } },
      };
    },
  });
  const update = installVersion(
    client,
    { name: "e/h" },
    app({ actions: ["update"] }),
    {
      files: ["e/h@main:compose.yaml"],
      images: { jellyfin: image },
      accept: async () => {},
      arrived: () => {},
    },
    progress,
  );
  await expect(update).rejects.toThrow("but isn't healthy");
  await server.stop(true);
  sleep.mockRestore();
});

test("one list that Komodo can't read doesn't hide the apps", async () => {
  let isBroken = true;
  const { server } = fakeKomodo({
    ...emptyKomodo,
    ListServers: () => [{ id: "1", name: "home", info: { state: "Ok" } }],
    ListFullActions: () =>
      isBroken
        ? Response.json(
            { error: "Failed to deserialize", trace: [] },
            { status: 500 },
          )
        : [],
  });
  const stop = new AbortController();
  const state: DriverUpdate = {};
  const connections = new Set<string | undefined>();
  const driver = komodoDriver({
    url: server.url.href,
    key: "K_1",
    secret: "S_1",
    machines: [{ id: "home", name: "Home", komodoServer: "home" }],
  });
  const run = driver.run((update) => {
    Object.assign(state, update);
    connections.add(update.connection?.state);
  }, stop.signal);
  const until = async (check: () => unknown) => {
    while (!check()) await Bun.sleep(5);
  };
  await until(() => state.alerts?.length);
  expect(state).toMatchObject({
    machines: [{ id: "home", online: true }],
    configSources: [],
    alerts: [
      {
        title: "Couldn't load the automations",
        text: expect.stringContaining("Failed to deserialize"),
      },
    ],
  });
  isBroken = false;
  // Whatever happens to an automation asks for the list again.
  await expect(driver.runAutomation("none", progress)).rejects.toThrow();
  await until(() => state.automations);
  expect(state.alerts).toEqual([]);
  expect([...connections]).toEqual(["connected"]);
  stop.abort();
  await run;
  await server.stop(true);
});

test("a change isn't applied when it holds something else than the person saw", async () => {
  let inKomodo = "A=seen";
  const source = () => ({
    name: "home",
    info: {
      pending_hash: "aaaaaaa",
      resource_updates: [
        {
          target: { type: "Stack", id: "a" },
          data: {
            type: "Update",
            data: {
              current: `[[stack]]\nname = "media"\nenvironment = "${inKomodo}"`,
              proposed: `[[stack]]\nname = "media"`,
            },
          },
        },
      ],
    },
  });
  let applied = 0;
  const { server } = fakeKomodo({
    ...emptyKomodo,
    ListFullResourceSyncs: () => [source()],
    RefreshResourceSyncPending: source,
    RunSync: () => {
      applied++;
      return done;
    },
  });
  const stop = new AbortController();
  const shown = Promise.withResolvers<void>();
  const driver = komodoDriver({
    url: server.url.href,
    key: "K_1",
    secret: "S_1",
    machines: [],
  });
  const run = driver.run(({ configSources }) => {
    if (configSources?.length) shown.resolve();
  }, stop.signal);
  await shown.promise;
  await driver.applyConfig("home", "aaaaaaa", progress);
  expect(applied).toBe(1);
  // Someone edits the same app in Komodo, and Git stays as it was.
  inKomodo = "A=made in Komodo";
  await expect(driver.applyConfig("home", "aaaaaaa", progress)).rejects.toThrow(
    "There are other changes by now.",
  );
  expect(applied).toBe(1);
  stop.abort();
  await run;
  await server.stop(true);
});
