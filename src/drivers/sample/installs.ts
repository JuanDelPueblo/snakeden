import { readApp } from "../../config/app.ts";
import { identify } from "../../config/identity.ts";
import { readImage, whyNotExact } from "../../config/image.ts";
import { contentId } from "../../core/content-id.ts";
import {
  type AppsDriver,
  type DescribeImage,
  gitFile,
  Problem,
  type UpdatesDriver,
} from "../../core/drivers.ts";
import type { App } from "../../core/types.ts";
import { sampleKey } from "./files.ts";
import type { Homelab } from "./homelab.ts";
import { setAppState } from "./homelab.ts";
import type { Wait } from "./index.ts";
import { requireOnline, waitOn } from "./trouble.ts";

const place = (path: string) => gitFile("example/homelab", "main", path);
const pathOf = (file: string) => file.replace(/^[^:]*:/, "");

/** An app whose name begins like this never works, so that a failed install can be tried too. */
const broken = /\/broken(-|$)/;

/** Traefik is on every machine, but not in the list of apps, which is long enough. */
const traefik = `services:
  traefik:
    image: traefik:v3.7.1
    restart: unless-stopped
    volumes: ["/var/lib/snakeden/traefik:/etc/traefik/apps:ro"]
    networks: [proxy]
networks:
  proxy:
    external: true
`;

/** The part of the pretend Git that whole folders go into and out of. */
export function sampleConfig(
  homelab: Homelab,
  wait: Wait,
): Pick<UpdatesDriver, "readConfig" | "addFolder" | "removeFolder"> {
  const inGit = () =>
    [...homelab.files.values()].flatMap((files) =>
      [...files].map(([file, text]) => [pathOf(file), text] as const),
    );
  return {
    async readConfig() {
      await wait(300);
      const machines = homelab.machines.flatMap(({ id }) => [
        [`${id}/machine.toml`, ""] as const,
        [`${id}/traefik/compose.yaml`, traefik] as const,
      ]);
      const rules = homelab.machines.map(
        ({ id }) => `  - path_regex: ^${id}/\n    age: ${sampleKey}\n`,
      );
      const files = new Map([
        [".sops.yaml", `creation_rules:\n${rules.join("")}`],
        ...machines,
        ...inGit(),
      ]);
      return { commit: contentId(JSON.stringify([...files])), files };
    },

    async addFolder({ folder, files }) {
      await wait(900);
      if (homelab.files.has(folder)) {
        throw new Problem(`Git has a folder ${folder} already.`, 409);
      }
      const own = Object.entries(files).map(
        ([path, text]) => [place(`${folder}/${path}`), text] as const,
      );
      homelab.files.set(folder, new Map(own));
    },

    async removeFolder(folder) {
      await wait(900);
      homelab.files.delete(folder);
      // Once neither Git nor the machine has it, nobody knows of it.
      homelab.apps = homelab.apps.filter(
        ({ id, installed }) => id !== folder || installed !== undefined,
      );
    },
  };
}

/** The part of the pretend machines that gets new apps. */
export function sampleInstalls(
  homelab: Homelab,
  wait: Wait,
  report: () => void,
): Required<
  Pick<AppsDriver, "isFor" | "installApp" | "hasApp" | "pauseBlocking">
> {
  return {
    isFor: (appId) =>
      homelab.machines.some(({ id }) => appId.startsWith(`${id}/`)),

    async installApp(appId, _, progress) {
      const machineId = appId.split("/")[0]!;
      requireOnline(homelab, machineId);
      const patience = waitOn(homelab, machineId, wait);
      progress.step("Waiting until the machine sees the app");
      await patience(700);
      const app = makeApp(homelab, appId);
      homelab.apps.push(app);
      report();
      progress.step("Downloading images");
      await patience(2500);
      progress.step("Starting the app");
      app.installed = `installed-${Date.now()}`;
      delete app.startInstalls;
      setAppState(app, "starting");
      report();
      await patience(1500);
      progress.step("Waiting until it works");
      await patience(1500);
      if (broken.test(appId)) {
        homelab.apps = homelab.apps.filter((one) => one !== app);
        report();
        throw new Problem(`${app.name} ends again and again.`);
      }
      setAppState(app, "running");
      app.canRemove = true;
      app.dataBytes = 48e6;
      report();
    },

    async pauseBlocking(machineId, isPaused) {
      await wait(500);
      const { dns } = homelab.machines.find(({ id }) => id === machineId)!;
      if (!dns) throw new Problem("This machine has no Pi-hole.", 409);
      const end = Date.now() + 5 * 60_000;
      Object.assign(dns, {
        blocks: !isPaused,
        pausedUntil: isPaused ? new Date(end).toISOString() : undefined,
      });
      report();
      if (!isPaused) return;
      void wait(5 * 60_000).then(() => {
        if (dns.pausedUntil !== new Date(end).toISOString()) return;
        Object.assign(dns, { blocks: true, pausedUntil: undefined });
        report();
      });
    },

    hasApp: async (appId) =>
      homelab.apps.some(({ id, installed }) => id === appId && installed),
  };
}

function makeApp(homelab: Homelab, appId: string): App {
  const files = new Map(
    [...(homelab.files.get(appId) ?? [])].map(([file, text]) => [
      pathOf(file).slice(appId.length + 1),
      text,
    ]),
  );
  const { app } = readApp(appId, files);
  const { name, description, icon, group, links } = identify(app);
  return {
    ...{ id: appId, machineId: appId.split("/")[0]!, name, links },
    ...(description && { description }),
    ...(icon && { icon }),
    ...(group && { group }),
    state: "stopped",
    services: (app.compose?.services ?? []).map((one) => ({
      ...{ name: one.name, image: one.image ?? "", state: "stopped" },
    })),
    updateAvailable: false,
    ...(app.settings.updates === "auto" && { updatesItself: true }),
    startInstalls: true,
    actions: [],
  };
}

/** Knows a version for every image, and never asks anybody. */
export const describeSampleImage: DescribeImage = async (image) => {
  const { name, tag = "latest" } = readImage(image);
  if (name.endsWith("/missing")) {
    throw new Problem(
      `There's no such version of the image ${name}, or it's private. Check its name and its version.`,
      422,
    );
  }
  const digest = `sha256:${new Bun.CryptoHasher("sha256").update(image).digest("hex")}`;
  const version = whyNotExact(`${name}:${tag}`) ? "4.2.0" : tag;
  return {
    ...{ image: `${name}:${version}@${digest}`, version },
    ...{ volumes: [], ports: [] },
  };
};
