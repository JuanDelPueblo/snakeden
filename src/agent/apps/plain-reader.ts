import { TOML, YAML } from "bun";
import { composeFile, traefikFile } from "./layout.ts";
import type { AppPlan, ReadApp } from "./types.ts";

type Data = Record<string, unknown>;
const dataOf = (value: unknown): Data =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Data)
    : {};
const listOf = (value: unknown) => (Array.isArray(value) ? value : []);

/**
 * Reads the files of an app without judging them. It holds the place of the full checks, and it's enough
 * for the tests of the engine, which refuses by itself what would be dangerous.
 */
export const readPlainly: ReadApp = ({ app, files }) => {
  const plan: AppPlan = {
    about: { name: app, links: [], updates: "ask", jobs: [] },
    ...{ problems: [], needs: [], ports: [], addresses: [], images: [] },
    secretOwners: {},
  };
  try {
    readSettings(plan, dataOf(TOML.parse(files.get("app.toml") ?? "")));
    const compose = dataOf(YAML.parse(files.get(composeFile) ?? ""));
    for (const [service, value] of Object.entries(dataOf(compose.services))) {
      const { image } = dataOf(value);
      if (typeof image === "string") plan.images.push({ service, image });
    }
    readTraefik(plan, dataOf(YAML.parse(files.get(traefikFile) ?? "")));
  } catch (error) {
    plan.problems.push(`The files of this app can't be read: ${error}`);
  }
  return plan;
};

function readSettings(plan: AppPlan, settings: Data) {
  const { about } = plan;
  if (typeof settings.name === "string") about.name = settings.name;
  if (settings.updates === "auto") about.updates = "auto";
  about.jobs = listOf(settings.job).map((job) => {
    const { name, service, schedule } = dataOf(job);
    return {
      ...{ name: String(name), service: String(service) },
      ...(schedule !== undefined && { schedule: String(schedule) }),
    };
  });
  plan.needs = listOf(settings.needs).map(String);
  for (const text of listOf(settings.ports)) {
    const [, from, to = from, protocol] =
      /^(\d+)(?:-(\d+))?\/(tcp|udp)$/.exec(String(text)) ?? [];
    if (!protocol) {
      plan.problems.push(`"${text}" isn't a port such as "53/udp".`);
      continue;
    }
    plan.ports.push({
      ...{ from: Number(from), to: Number(to) },
      protocol: protocol as "tcp" | "udp",
    });
  }
  for (const [file, owner] of Object.entries(dataOf(settings.secret_files))) {
    const [user = 0, group = 0] = String(owner).split(":").map(Number);
    plan.secretOwners[file] = { user, group };
  }
}

function readTraefik(plan: AppPlan, { http }: Data) {
  const { routers, services } = dataOf(http);
  for (const router of Object.values(dataOf(routers)).map(dataOf)) {
    const { loadBalancer } = dataOf(dataOf(services)[String(router.service)]);
    const server = dataOf(listOf(dataOf(loadBalancer).servers)[0]).url;
    for (const [, host] of String(router.rule).matchAll(/Host\(`([^`]+)`\)/g)) {
      plan.about.links.push({ label: host!, url: `https://${host}` });
      plan.addresses.push({
        ...{ host: host!, path: "/" },
        ...(typeof server === "string" && { server }),
      });
    }
  }
}
