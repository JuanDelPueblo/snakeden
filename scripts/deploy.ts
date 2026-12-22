import { KomodoClient } from "komodo_client";
import {
  type Client,
  connectionProblem,
  isLost,
  requestProblem,
} from "../src/drivers/komodo/api.ts";

/**
 * Deploys one commit of SnakeDen from your computer. GitHub builds the image but can't reach Komodo,
 * because Komodo is only on the private network.
 *
 *   bun run deploy             the newest commit on main
 *   bun run deploy COMMIT_ID   any commit on main, for example to go back
 */
const repository = "JuanDelPueblo/snakeden";
const image = "juandelpueblo/snakeden";
const variable = "SNAKEDEN_COMMIT";
const stack = process.env.DEN_STACK ?? "snakeden";

const waitForBuildMs = 20 * 60 * 1000;
const waitForStartMs = 60 * 1000;

if (import.meta.main) {
  try {
    await deploy(process.argv[2] ?? "main");
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}

export async function deploy(wanted: string) {
  const komodo = KomodoClient(need("KOMODO_URL"), {
    type: "api-key",
    params: { key: need("KOMODO_KEY"), secret: need("KOMODO_SECRET") },
  });
  // Checked first, so that nobody waits for a build and then learns that something is missing.
  await checkKomodo(komodo);

  const { sha, commit } = await github<{
    sha: string;
    commit: { message: string };
  }>(`commits/${encodeURIComponent(wanted)}`);
  console.log(`${sha.slice(0, 7)}  ${commit.message.split("\n")[0]}`);

  await waitForImage(sha);
  const previous = await setCommit(komodo, sha).catch((error) => {
    throw requestProblem(error, `Couldn't set ${variable} in Komodo.`);
  });
  const back =
    previous && previous !== sha
      ? ` To run the previous version again: bun run deploy ${previous}`
      : "";

  console.log("Deploying...");
  try {
    const update = await komodo.execute_and_poll("DeployStack", { stack });
    if (!("status" in update && update.success)) {
      throw new Error("Komodo couldn't deploy it. Its log says why.");
    }
    await waitUntilHealthy(komodo, sha);
  } catch (error) {
    if (isLost(error)) {
      throw new Error(
        `Komodo stopped answering, and may still finish the deploy. Look at the stack ${stack} there.${back}`,
        { cause: error },
      );
    }
    // Otherwise the next deploy by anyone would start a commit that didn't work.
    if (previous) {
      await setCommit(komodo, previous).catch(() =>
        console.error(`${variable} in Komodo still names the new commit.`),
      );
    }
    const { message } =
      error instanceof Error
        ? error
        : requestProblem(error, "Komodo couldn't deploy it.");
    throw new Error(`${message}${back}`, { cause: error });
  }
  console.log("Deployed.");
}

async function checkKomodo(komodo: Client) {
  const { admin } = await komodo.getUser().catch((error) => {
    throw new Error(connectionProblem(error), { cause: error });
  });
  if (!admin) {
    throw new Error(
      "KOMODO_KEY doesn't belong to an admin, and Komodo lets only admins change variables. Create an API key for your own account in Komodo and put it into .env.",
    );
  }
  const { config } = await komodo.read("GetStack", { stack }).catch((error) => {
    throw requestProblem(error);
  });
  // Komodo gives its variables only to places that name them like this.
  if (!JSON.stringify(config).includes(`[[${variable}]]`)) {
    throw new Error(
      `The stack ${stack} doesn't get the commit. Add this line to its Environment in Komodo: ${variable}=[[${variable}]]`,
    );
  }
}

/** Returns the commit that was there before. */
async function setCommit(komodo: Client, value: string) {
  const variables = await komodo.read("ListVariables", {});
  const previous = variables.find(({ name }) => name === variable)?.value;
  if (previous === undefined) {
    await komodo.write("CreateVariable", {
      name: variable,
      value,
      description: "The commit of SnakeDen that runs. Set by `bun run deploy`.",
    });
  } else {
    await komodo.write("UpdateVariableValue", { name: variable, value });
  }
  return previous;
}

/** Komodo is done as soon as the container exists, even if SnakeDen then stops with an error. */
async function waitUntilHealthy(komodo: Client, sha: string) {
  const services = await komodo.read("ListStackServices", { stack });
  const den = services.find((one) => one.image.includes(image));
  const until = Date.now() + waitForStartMs;
  while (Date.now() < until) {
    const container =
      den &&
      (await komodo.read("InspectStackContainer", {
        stack,
        service: den.service,
      }));
    if (!container?.Config?.Image?.endsWith(`:${sha}`)) {
      throw new Error(
        `The stack ${stack} doesn't run this commit. Its image must be ghcr.io/${image}:\${${variable}}.`,
      );
    }
    if (container.State?.Health?.Status === "healthy") return;
    if ((container.RestartCount ?? 0) >= 3) break;
    await Bun.sleep(1000);
  }
  throw new Error("SnakeDen doesn't start. Its log in Komodo says why.");
}

/** The image exists once every check has passed. */
async function waitForImage(sha: string) {
  const until = Date.now() + waitForBuildMs;
  let waiting = false;
  while (Date.now() < until) {
    const { workflow_runs: runs } = await github<{
      workflow_runs: {
        status: string;
        conclusion: string | null;
        html_url: string;
      }[];
    }>(`actions/workflows/checks.yml/runs?event=push&head_sha=${sha}`);
    const run = runs[0];
    if (run?.status === "completed") {
      if (run.conclusion === "success") return checkImage(sha);
      throw new Error(`The checks failed: ${run.html_url}`);
    }
    if (!run && (await imageExists(sha)) === "yes") return;
    if (!waiting) {
      console.log("Waiting for GitHub to finish the checks and the image...");
    }
    waiting = true;
    // GitHub allows 60 requests an hour without a login.
    await Bun.sleep(30_000);
  }
  throw new Error("GitHub took too long. Is this commit on main?");
}

async function checkImage(sha: string) {
  const exists = await imageExists(sha);
  if (exists === "yes") return;
  throw new Error(
    exists === "private"
      ? `The image isn't public. Open https://github.com/users/${repository.split("/")[0]}/packages/container/snakeden/settings and change its visibility.`
      : "The checks passed, but there is no image for this commit.",
  );
}

async function imageExists(sha: string): Promise<"yes" | "no" | "private"> {
  const scope = `repository:${image}:pull`;
  const login = await fetch(`https://ghcr.io/token?scope=${scope}`);
  if (!login.ok) return "private";
  const { token } = (await login.json()) as { token: string };
  const manifest = await fetch(`https://ghcr.io/v2/${image}/manifests/${sha}`, {
    method: "HEAD",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept:
        "application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json",
    },
  });
  return manifest.ok ? "yes" : "no";
}

async function github<Reply>(path: string): Promise<Reply> {
  const response = await fetch(
    `https://api.github.com/repos/${repository}/${path}`,
  );
  if (response.status === 404 || response.status === 422) {
    throw new Error("GitHub doesn't know this commit. Push it first.");
  }
  if (!response.ok) {
    throw new Error(`GitHub answered with an error (${response.status}).`);
  }
  return (await response.json()) as Reply;
}

function need(name: string): string {
  const value = process.env[name];
  if (value) return value;
  throw new Error(
    `${name} is missing. Put KOMODO_URL, KOMODO_KEY and KOMODO_SECRET into the ignored file .env.`,
  );
}
