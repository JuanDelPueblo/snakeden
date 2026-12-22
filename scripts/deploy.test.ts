import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { deploy } from "./deploy.ts";

const sha = "b".repeat(40);
const older = "a".repeat(40);
const name = "ghcr.io/juandelpueblo/snakeden";

/** What Komodo knows. Each test changes what it is about. */
function homelab() {
  return {
    admin: true,
    environment: "SNAKEDEN_COMMIT=[[SNAKEDEN_COMMIT]]",
    variable: older as string | undefined,
    deploy: () => json({ status: "Complete", success: true }),
    container: () => ({
      Config: { Image: `${name}:${sha}` },
      State: { Health: { Status: "healthy" } },
      RestartCount: 0,
    }),
    asked: [] as string[],
  };
}
let komodo: ReturnType<typeof homelab>;
const spies: { mockRestore: () => void }[] = [];

beforeEach(() => {
  komodo = homelab();
  Object.assign(process.env, {
    KOMODO_URL: "http://komodo.example.com",
    KOMODO_KEY: "key",
    KOMODO_SECRET: "secret",
  });
  spies.push(
    spyOn(globalThis, "fetch").mockImplementation((async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.host !== "komodo.example.com") return elsewhere(url);
      return answer(
        url.pathname.split("/").at(-1)!,
        JSON.parse(String(init?.body ?? "{}")),
      );
    }) as typeof fetch),
    spyOn(console, "log").mockImplementation(() => {}),
    spyOn(Bun, "sleep").mockResolvedValue(undefined),
  );
});

afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
  for (const key of ["URL", "KEY", "SECRET"]) {
    delete process.env[`KOMODO_${key}`];
  }
});

const json = (body: unknown, status = 200) => Response.json(body, { status });
const refusal = (error: string, status: number) =>
  json({ error, trace: [] }, status);

/** GitHub has passed the checks of the commit, and the image is there. */
function elsewhere({ host, pathname }: URL): Response {
  if (host === "ghcr.io") return json({ token: "t" });
  if (!pathname.includes("/actions/")) {
    return json({ sha, commit: { message: "Add a thing" } });
  }
  return json({
    workflow_runs: [{ status: "completed", conclusion: "success" }],
  });
}

function answer(request: string, params: { value?: string }): Response {
  komodo.asked.push(request);
  switch (request) {
    case "user":
      return json({ admin: komodo.admin });
    case "GetStack":
      return json({ config: { environment: komodo.environment } });
    case "ListVariables":
      return json(
        komodo.variable === undefined
          ? []
          : [{ name: "SNAKEDEN_COMMIT", value: komodo.variable }],
      );
    case "CreateVariable":
    case "UpdateVariableValue":
      komodo.variable = params.value;
      return json({});
    case "DeployStack":
      return komodo.deploy();
    case "ListStackServices":
      return json([
        { service: "other", image: "example/other:1" },
        { service: "den", image: `${name}:${sha}` },
      ]);
    case "InspectStackContainer":
      return json(komodo.container());
    default:
      return refusal(`Unexpected request ${request}`, 500);
  }
}

test("a deploy sets the commit and ends when SnakeDen is healthy", async () => {
  const healthy = komodo.container();
  const states = ["starting", "starting", "healthy"];
  komodo.container = () => ({
    ...healthy,
    State: { Health: { Status: states.shift()! } },
  });
  await deploy("main");
  expect(komodo.variable).toBe(sha);
  expect(states).toEqual([]);

  komodo = { ...homelab(), variable: undefined };
  await deploy("main");
  expect(komodo.variable).toBe(sha);
});

test("what is missing in Komodo is said before the wait for GitHub", async () => {
  komodo.admin = false;
  await expect(deploy("main")).rejects.toThrow("doesn't belong to an admin");
  expect(komodo.asked).toEqual(["user"]);

  komodo.admin = true;
  komodo.environment = "";
  await expect(deploy("main")).rejects.toThrow(
    "SNAKEDEN_COMMIT=[[SNAKEDEN_COMMIT]]",
  );
  expect(komodo.variable).toBe(older);
});

test("a commit that doesn't run is taken back, with the way to the one before", async () => {
  const healthy = komodo.container();
  const back = `bun run deploy ${older}`;
  const cases = {
    "Komodo couldn't deploy it": {
      deploy: () => json({ status: "Complete", success: false }),
    },
    "Did not find any Stack": {
      deploy: () => refusal("Did not find any Stack matching den", 404),
    },
    "SnakeDen doesn't start": {
      container: () => ({
        ...healthy,
        State: { Health: { Status: "starting" } },
        RestartCount: 3,
      }),
    },
    "doesn't run this commit": {
      container: () => ({ ...healthy, Config: { Image: `${name}:${older}` } }),
    },
  };
  for (const [problem, change] of Object.entries(cases)) {
    komodo = { ...homelab(), ...change };
    const error = await deploy("main").catch((error: Error) => error);
    expect(error).toHaveProperty("message", expect.stringContaining(problem));
    expect(error).toHaveProperty("message", expect.stringContaining(back));
    expect(komodo.variable).toBe(older);
  }
});

test("a lost answer leaves the commit, because the deploy may go on", async () => {
  komodo.deploy = () => {
    throw new TypeError("The connection broke");
  };
  await expect(deploy("main")).rejects.toThrow("may still finish");
  expect(komodo.variable).toBe(sha);
});
