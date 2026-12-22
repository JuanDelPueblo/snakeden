import { KomodoClient } from "komodo_client";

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

if (import.meta.main) {
  try {
    await deploy(process.argv[2] ?? "main");
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}

async function deploy(wanted: string) {
  // Checked first, so that nobody waits for a build and then learns that the key is missing.
  const komodo = KomodoClient(need("KOMODO_URL"), {
    type: "api-key",
    params: { key: need("KOMODO_KEY"), secret: need("KOMODO_SECRET") },
  });

  const { sha, commit } = await github<{
    sha: string;
    commit: { message: string };
  }>(`commits/${encodeURIComponent(wanted)}`);
  console.log(`${sha.slice(0, 7)}  ${commit.message.split("\n")[0]}`);

  await waitForImage(sha);

  const variables = await komodo.read("ListVariables", {});
  const previous = variables.find(({ name }) => name === variable)?.value;
  if (previous === undefined) {
    await komodo.write("CreateVariable", {
      name: variable,
      value: sha,
      description: "The commit of SnakeDen that runs. Set by `bun run deploy`.",
    });
  } else {
    await komodo.write("UpdateVariableValue", { name: variable, value: sha });
  }

  console.log("Deploying...");
  const update = await komodo.execute_and_poll("DeployStack", { stack });
  if ("status" in update && update.success) {
    console.log("Deployed.");
    return;
  }
  if (previous) {
    await komodo.write("UpdateVariableValue", {
      name: variable,
      value: previous,
    });
  }
  const back = previous
    ? ` To run the previous version again: bun run deploy ${previous}`
    : "";
  throw new Error(`Komodo couldn't deploy it. Its log says why.${back}`);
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
