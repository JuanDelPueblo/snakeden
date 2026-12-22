// Lets this machine join a real Komodo in Docker. It runs only with SETUP_TEST=1. KOMODO_VERSION
// chooses the version. Core is called "jointest-core", but setup always calls the project of a
// machine that joins "komodo", so this refuses to run where one exists.
import { $ } from "bun";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { emptyRepository, gitHost } from "../../scripts/setup-world.ts";
import { host } from "./host.ts";
import { joinSteps } from "./install.ts";
import { secretFiles, versions } from "./layout.ts";
import { writeSecrets } from "./secrets.ts";
import { apply, plan } from "./steps.ts";
import type { JoinAnswers, Setup } from "./types.ts";

const version = process.env.KOMODO_VERSION || versions.komodo;
const token = "only-for-this-test";
let folder = "";
let setup: Setup<JoinAnswers>;
let git: ReturnType<typeof gitHost>;

const run = () => apply(joinSteps(setup), () => {});
const useKey = (key: string) =>
  writeSecrets(folder, secretFiles.periphery, {
    PERIPHERY_ONBOARDING_KEY: key,
  });
const inCore = (...command: string[]) =>
  $`docker exec jointest-core ${command}`.quiet().nothrow();

/** Periphery remembers here which Komodo it belongs to. */
const remembered = ["core.pub", "core.pq"].map(
  (name) => `/etc/komodo/keys/${name}`,
);

async function removeAll() {
  if (!folder) return;
  git?.stop();
  await $`docker compose -p komodo down --volumes --timeout 2`
    .quiet()
    .nothrow();
  await $`docker rm -f -v jointest-core jointest-mongo`.quiet().nothrow();
  await $`docker network rm jointest`.quiet().nothrow();
  await rm(folder, { recursive: true, force: true });
  for (const file of remembered) await rm(file, { force: true });
}

describe.skipIf(!process.env.SETUP_TEST)(`joining Komodo ${version}`, () => {
  beforeAll(async () => {
    const there =
      await $`docker ps -aq --filter label=com.docker.compose.project=komodo`.text();
    if (there.trim() || (await Bun.file(remembered[0]!).exists()))
      throw new Error("A Komodo is on this machine already.");
    folder = await mkdtemp(join(tmpdir(), "jointest-"));
    await emptyRepository(join(folder, "git/home/config"));
    git = gitHost({ port: 0, folder: join(folder, "git"), token });

    await $`docker network create jointest`.quiet();
    await $`docker run -d --name jointest-mongo --network jointest mongo:${versions.mongo} --quiet`.quiet();
    await $`docker run -d --init --name jointest-core --network jointest -p 29121:9120 -e KOMODO_DATABASE_ADDRESS=jointest-mongo:27017 -e KOMODO_BIND_IP=0.0.0.0 -e KOMODO_LOCAL_AUTH=true -e KOMODO_INIT_ADMIN_USERNAME=admin -e KOMODO_INIT_ADMIN_PASSWORD=${token} ghcr.io/moghtech/komodo-core:${version}`.quiet();
    // Docker keeps the networks of two projects apart, so Periphery takes the way over the host.
    const address = Object.values(networkInterfaces())
      .flat()
      .find((entry) => entry?.family === "IPv4" && !entry.internal)!.address;
    for (let tries = 0; ; tries++) {
      const { exitCode } = await inCore(
        ...["curl", "-sf", "localhost:9120/version"],
      );
      if (exitCode === 0) break;
      if (tries > 60) throw new Error("Komodo doesn't start.");
      await Bun.sleep(1000);
    }
    setup = {
      answers: {
        mode: "join",
        machine: "Second server",
        repo: `http://127.0.0.1:${git.port}/home/config`,
        repoToken: token,
        komodoUrl: `http://${address}:29121`,
        onboardingKey: "",
      },
      folder,
      version: "test",
      timezone: "Etc/UTC",
      host,
      say: () => {},
    };
  }, 120_000);
  afterAll(removeAll, 60_000);

  test("a wrong key fails, also the second time", async () => {
    const wrong = "a-wrong-key-with-32-characters-0";
    await useKey(wrong);
    await expect(run()).rejects.toThrow("Komodo didn't let this machine in");
    expect(await plan(joinSteps(setup))).toHaveLength(1);
  }, 120_000);

  test("the right key lets it in, and another run changes nothing", async () => {
    const admin = await inCore(
      ...["km", "create", "api-key", "--for", "admin", "jointest"],
    );
    const { key: id, secret } = JSON.parse(
      /\{[^}]*\}/.exec(admin.stdout.toString())![0],
    );
    const made =
      await $`docker exec -e KOMODO_CLI_HOST=http://localhost:9120 -e KOMODO_CLI_KEY=${id} -e KOMODO_CLI_SECRET=${secret} jointest-core km create onboarding-key jointest`
        .quiet()
        .nothrow();
    const key = /"private_key": "([^"]+)"/.exec(made.stdout.toString())?.[1];
    if (!key) throw new Error(`Komodo made no key: ${made.stderr}`);
    await useKey(key);
    await run();
    expect(await plan(joinSteps(setup))).toEqual([]);
    const file = await Bun.file(
      join(folder, "repo/second-server/komodo/compose.yaml"),
    ).text();
    expect(file).toContain(`komodo-periphery:${version}`);
    expect(file).not.toContain(key);
  }, 120_000);
});
