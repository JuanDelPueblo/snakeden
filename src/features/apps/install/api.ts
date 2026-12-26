import { readAppSettings } from "../../../config/app-settings.ts";
import { composeFile, settingsFile, traefikFile } from "../../../config/app.ts";
import { machineFile } from "../../../config/check-repo.ts";
import type { Den } from "../../../core/den.ts";
import {
  type DescribeImage,
  type ImageFacts,
  Problem,
} from "../../../core/drivers.ts";
import { type Api, readBody } from "../../../core/http.ts";
import { catalog } from "./catalog.ts";
import { startInstall, Turns } from "./install.ts";
import { type OwnFile, readOwnFile } from "./own-file.ts";
import {
  planInstall,
  type Planned,
  siteOf,
  type Surroundings,
} from "./plan.ts";
import type {
  AnswerMistake,
  CatalogEntry,
  InstallRequest,
  InstallSite,
  OwnApp,
} from "./shared.ts";
import type { Template } from "./template.ts";

/** Images don't change while somebody fills in a form. */
const rememberMs = 60 * 60_000;
const mostRemembered = 500;

/** Installs apps from the catalog, and from a Compose file that somebody pastes. */
export const installApi =
  (describeImage: DescribeImage) =>
  (den: Den): Api => {
    const { state } = den;
    const describe = remember(describeImage);
    const turns = new Turns();

    /** What an install on this machine needs, or a `Problem` that says what is missing. */
    function connect(machineId: string) {
      const machine = state.read().machines.find(({ id }) => id === machineId);
      if (!machine)
        throw new Problem("This machine doesn't exist anymore.", 404);
      const git = state.updatesDriver();
      if (!git) {
        throw new Problem(
          "Apps are installed from a repository on GitHub, and SnakeDen has none yet. Set GITHUB_REPO and GITHUB_TOKEN first.",
          409,
        );
      }
      const driver = state
        .appsDrivers()
        .find((one) => one.isFor?.(`${machineId}/any`));
      const isReady = driver?.installApp && driver.hasApp && driver.sealSecrets;
      if (!driver || !isReady || machine.online !== true) {
        throw new Problem(
          `${machine.name} doesn't answer. Make sure that it's on, and try again.`,
          503,
        );
      }
      return { machine, git, driver };
    }

    async function surroundingsOf({
      machine,
      git,
    }: Pick<
      ReturnType<typeof connect>,
      "machine" | "git"
    >): Promise<Surroundings> {
      const { files } = await git.readConfig((path) => {
        const parts = path.split("/");
        const name = parts.at(-1)!;
        return (
          path === ".sops.yaml" ||
          (parts.length === 2 && name === machineFile) ||
          (parts.length === 3 &&
            [composeFile, settingsFile, traefikFile].includes(name))
        );
      });
      const { pools, apps, dens } = state.read();
      const isOwn = (one: { machineId: string }) =>
        one.machineId === machine.id;
      return {
        machine: { id: machine.id, name: machine.name },
        repo: files,
        pools: pools.filter(isOwn).map(({ name }) => name),
        others: apps.filter(isOwn).map(({ id }) => id.split("/")[1]!),
        isKeyMissing: machine.missingKey !== undefined,
        dens,
      };
    }

    /** The app that a request is about. */
    async function findTemplate(
      { template: id, compose = "", env = "" }: InstallRequest,
      pools: string[],
    ): Promise<
      | (Pick<OwnFile, "template"> & Partial<OwnFile>)
      | { mistakes: AnswerMistake[] }
    > {
      if (id === undefined) {
        return await readOwnFile(compose, { env, pools, describe });
      }
      const template = catalog.find((one) => one.id === id);
      if (!template) {
        throw new Problem("This app isn't in the list anymore.", 404);
      }
      return { template };
    }

    async function plan(request: InstallRequest): Promise<
      | {
          planned: Planned;
          template: Template;
          surroundings: Surroundings;
          connected: ReturnType<typeof connect>;
        }
      | { mistakes: AnswerMistake[] }
    > {
      const connected = connect(request.machine);
      const surroundings = await surroundingsOf(connected);
      const { pools } = siteOf(surroundings);
      const found = await findTemplate(request, pools);
      if ("mistakes" in found) return found;
      const { template } = found;
      const planned = planInstall(template, request, surroundings, found);
      if ("mistakes" in planned) return planned;
      return { planned, template, surroundings, connected };
    }

    return {
      "/api/install/catalog": {
        GET: () =>
          Response.json({
            templates: catalog.map(entryOf),
            needsGitHub: !state.updatesDriver(),
          }),
      },

      "/api/install/site": {
        async GET(request) {
          const id = new URL(request.url).searchParams.get("machine") ?? "";
          let connected;
          try {
            connected = connect(id);
          } catch (error) {
            // To try again wouldn't help, unlike with a machine that is off.
            if (!(error instanceof Problem) || error.status !== 409)
              throw error;
            const none = { taken: [], hosts: [], pools: [] };
            return Response.json({
              ...none,
              problem: error.message,
              needsGitHub: !state.updatesDriver(),
            });
          }
          const site = siteOf(await surroundingsOf(connected));
          return Response.json(site satisfies InstallSite);
        },
      },

      /** Reads a pasted file, and answers with what the form has to ask. */
      "/api/install/read": {
        async POST(request) {
          const body = readRequest(await readBody(request));
          const { pools } = siteOf(await surroundingsOf(connect(body.machine)));
          const { compose = "", env = "" } = body;
          const read = await readOwnFile(compose, { env, pools, describe });
          if ("mistakes" in read) return Response.json(read);
          const { template, services, address, changes } = read;
          const { name, questions } = template;
          const answer: OwnApp = {
            ...{ name, questions, services, changes },
            ...(address && { address }),
          };
          return Response.json(answer);
        },
      },

      "/api/install/plan": {
        async POST(request) {
          const found = await plan(readRequest(await readBody(request)));
          return Response.json(
            "mistakes" in found ? found : found.planned.plan,
          );
        },
      },

      "/api/install/start": {
        async POST(request) {
          const body = await readBody(request);
          const wanted = readRequest(body);
          const found = await plan(wanted);
          if ("mistakes" in found) return Response.json(found);
          const { planned, template, connected } = found;
          if (planned.plan.id !== body.plan) {
            throw new Problem(
              "Something has changed since you looked. Look at it again.",
              409,
            );
          }
          return Response.json(
            startInstall(den, planned, template, connected, turns, () =>
              plan(wanted),
            ),
          );
        },
      },
    };
  };

const entryOf = ({
  id,
  name,
  description = "",
  group = "",
  icon,
  website = "",
  questions,
  loginHint,
  settings,
}: Template): CatalogEntry => ({
  ...{ id, name, description, group, website, questions },
  ...(icon && { icon }),
  ...(loginHint && { loginHint }),
  ...(readAppSettings(settings, () => {}).provides?.kind === "login" && {
    isLogin: true,
  }),
});

/** Asks a registry only once for the same image. */
function remember(describe: DescribeImage): DescribeImage {
  const known = new Map<string, { at: number; facts: Promise<ImageFacts> }>();
  return (image) => {
    const before = known.get(image);
    if (before && Date.now() - before.at < rememberMs) return before.facts;
    const facts = describe(image);
    if (known.size >= mostRemembered) known.clear();
    known.set(image, { at: Date.now(), facts });
    facts.catch(() => known.delete(image));
    return facts;
  };
}

/** Takes only what an `InstallRequest` has, each with its right type. */
function readRequest(body: Record<string, unknown>): InstallRequest {
  const refuse = () =>
    new Problem("The request isn't valid. Reload the page.", 400);
  const text = (name: string, longest = 1000) => {
    const value = body[name];
    if (value === undefined) return undefined;
    if (typeof value !== "string" || value.length > longest) throw refuse();
    return value;
  };
  const { answers = {}, opens, updatesItself = false } = body;
  if (typeof answers !== "object" || answers === null) throw refuse();
  const all = Object.entries(answers);
  if (all.length > 200) throw refuse();
  for (const [, value] of all) {
    if (typeof value !== "string" || value.length > 100_000) throw refuse();
  }
  if (typeof updatesItself !== "boolean") throw refuse();
  const { service, port } = (opens ?? {}) as Record<string, unknown>;
  if (opens !== undefined) {
    if (typeof service !== "string" || typeof port !== "number") throw refuse();
  }
  const template = text("template");
  const compose = text("compose", 300_000);
  const env = text("env", 100_000);
  const address = text("address");
  const access = text("access") as InstallRequest["access"];
  if (access && !["everyone", "login", "tailscale"].includes(access)) {
    throw refuse();
  }
  return {
    ...{ machine: text("machine") ?? "", name: text("name") ?? "" },
    ...(template !== undefined && { template }),
    ...(compose !== undefined && { compose }),
    ...(env !== undefined && { env }),
    ...(address !== undefined && { address }),
    ...(access && { access }),
    ...(opens !== undefined && {
      opens: { service: service as string, port: port as number },
    }),
    ...{ answers: Object.fromEntries(all) as Record<string, string> },
    updatesItself,
  };
}
