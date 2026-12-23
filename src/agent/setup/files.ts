import { randomBytes } from "node:crypto";
import { addKey } from "../../config/add-key.ts";
import { checkRepo } from "../../config/check-repo.ts";
import { asData, readYaml } from "../../config/data.ts";
import { type Files, foldersIn, has } from "../../config/files.ts";
import { registrySecretOf } from "../../config/machine.ts";
import { readSopsRules, recipientsFor } from "../../config/sops.ts";
import { AgentProblem } from "../system.ts";
import type { NewFiles } from "./repo.ts";
import { traefikFiles } from "./traefik.ts";

export const denApp = "snakeden";
export const proxyApp = "traefik";

/** What the first machine needs in the config repo. */
export type Wanted = {
  /** Its folder. */
  machine: string;
  /** Its public key for secrets. */
  publicKey: string;
  repo: string;
  domain: string;
  /** The name at which the den opens, without https:// */
  address: string;
  secrets: {
    cloudflareToken: string;
    /** Undefined when the den in the repo has one already. */
    password?: string;
    writeToken: string;
    readToken: string;
    images?: { user: string; token: string };
  };
  /** The commit of SnakeDen whose checks the workflow runs. */
  checks: string;
};

/** The keys that open the secrets of a machine, as the repo says. */
export function keysOf(files: Files, machine: string): string[] {
  const read = readSopsRules(files.get(".sops.yaml") ?? "");
  return "rules" in read
    ? (recipientsFor(read.rules, `${machine}/any-app/secrets.env`) ?? [])
    : [];
}

export const machinesIn = (files: Files): string[] =>
  foldersIn(files).filter((one) => files.has(`${one}/machine.toml`));

/** The app that is the den, and where it opens. Undefined when this machine has none. */
export function denOn(
  files: Files,
  machine: string,
): { app: string; address: string } | undefined {
  for (const [path, text] of files) {
    const [folder, app = "", file, ...rest] = path.split("/");
    if (folder !== machine || file !== "compose.yaml" || rest.length > 0) {
      continue;
    }
    const yaml = readYaml(text);
    if ("mistake" in yaml) continue;
    for (const service of Object.values(asData(yaml.data.services))) {
      const { image, environment } = asData(service);
      if (!/(^|\/)snakeden[:@]/.test(String(image))) continue;
      const url = asData(environment).DEN_URL;
      if (typeof url === "string") return { app, address: url };
    }
  }
  return undefined;
}

const workflow = ".github/workflows/checks.yaml";
/** All the names under which Renovate looks for its settings. */
const isRenovateFile = (path: string) =>
  /^((\.github|\.gitlab)\/)?renovate\.json5?$|^\.renovaterc(\.json5?)?$/.test(
    path,
  );

/** What the repo doesn't have yet, by its path. A file or an app that is there stays as it is. */
export function missingIn(files: Files, wanted: Wanted): string[] {
  const { machine, publicKey } = wanted;
  const toml = `${machine}/machine.toml`;
  return [
    ...(keysOf(files, machine).includes(publicKey) ? [] : [".sops.yaml"]),
    ...([...files.keys()].some(isRenovateFile) ? [] : ["renovate.json"]),
    ...(files.has(workflow) ? [] : [workflow]),
    // One that nobody has changed can still get the registry for private images.
    ...(!files.has(toml) ||
    (wanted.secrets.images && files.get(toml) === machineToml())
      ? [toml]
      : []),
    ...[proxyApp, denApp]
      .filter((app) => !has(files, `${machine}/${app}`))
      .map((app) => `${machine}/${app}/`),
  ];
}

/** Makes what is missing, and checks the whole repo with it. */
export async function newFiles(
  files: Files,
  wanted: Wanted,
  {
    findImage,
    encrypt,
  }: {
    /** The image of the den, with its digest. */
    findImage: () => Promise<string>;
    encrypt: (values: Record<string, string>) => Promise<string>;
  },
): Promise<NewFiles> {
  const { machine, publicKey, repo, domain, address, secrets } = wanted;
  const missing = new Set(missingIn(files, wanted));
  const added: NewFiles = {};
  const addApp = async (
    app: string,
    own: Record<string, string>,
    values: Record<string, string>,
  ) => {
    for (const [name, text] of Object.entries(own)) {
      added[`${machine}/${app}/${name}`] = text;
    }
    added[`${machine}/${app}/secrets.env`] = await encrypt(values);
  };

  if (missing.has(".sops.yaml")) {
    const before = files.get(".sops.yaml") ?? sopsStart;
    const next = addKey(before, machine, publicKey);
    if (!next) {
      throw new AgentProblem(
        `Setup can't add the key of this machine to .sops.yaml in ${repo}. Write this rule at the start of creation_rules, and run setup again:\n\n${addKey("", machine, publicKey)}`,
      );
    }
    added[".sops.yaml"] = next;
  }
  if (missing.has("renovate.json")) added["renovate.json"] = renovate;
  if (missing.has(workflow)) added[workflow] = workflowFile(wanted.checks);
  if (missing.has(`${machine}/machine.toml`)) {
    const { images } = secrets;
    added[`${machine}/machine.toml`] = machineToml(images?.user);
    if (images) {
      const name = registrySecretOf(imagesHost);
      added[`${machine}/secrets.env`] = await encrypt({ [name]: images.token });
    }
  }
  if (missing.has(`${machine}/${proxyApp}/`)) {
    await addApp(proxyApp, traefikFiles(domain), {
      CF_DNS_API_TOKEN: secrets.cloudflareToken,
    });
  }
  if (missing.has(`${machine}/${denApp}/`)) {
    const { password, writeToken, readToken } = secrets;
    if (!password) throw new Error("A new den needs a password.");
    const image = await findImage();
    await addApp(denApp, denFiles({ image, address, repo }), {
      DEN_PASSWORD: password,
      DEN_SESSION_KEY: randomBytes(32).toString("hex"),
      GITHUB_TOKEN: writeToken,
      GITHUB_MACHINES_TOKEN: readToken,
    });
  }
  if (Object.keys(added).length > 0) requireRight(files, added, wanted);
  return added;
}

/** A machine refuses an app with a mistake, so nothing with one may get into the repo. */
function requireRight(
  files: Files,
  added: NewFiles,
  { machine, repo }: Wanted,
): void {
  const next = new Map([...files, ...Object.entries(added)]);
  const mistakes = checkRepo(next).filter(
    ({ level, file }) =>
      level === "error" &&
      // Those of other machines are nobody's business here.
      (file.startsWith(`${machine}/`) || file === ".sops.yaml"),
  );
  if (mistakes.length === 0) return;
  throw new AgentProblem(
    `Something in ${repo} has to be corrected first:\n${mistakes.map(({ file, text }) => `- ${file}: ${text}`).join("\n")}`,
  );
}

/** Whether an app has something of its own that a new installation wouldn't have. */
export const keepsData = (files: Files, machine: string, app: string) =>
  (files.get(`${machine}/${app}/compose.yaml`) ?? "").includes("APP_DATA");

const sopsStart = `# Each machine opens only its own secrets. The keys here are the public halves, which nobody has to hide.
`;

/** The registry of GitHub, where the images of most private apps are. */
export const imagesHost = "ghcr.io";

const machineToml = (
  imagesUser?: string,
) => `# What this machine needs besides its apps, such as pools, shares and VMs. An empty file is fine.
# https://github.com/JuanDelPueblo/snakeden/blob/main/docs/config-repo.md#machinetoml
${
  imagesUser
    ? `
# For private images. The token is in secrets.env.
[[registry]]
host = "${imagesHost}"
user = ${JSON.stringify(imagesUser)}
`
    : ""
}`;

function denFiles({
  image,
  address,
  repo,
}: {
  image: string;
  address: string;
  repo: string;
}): Record<string, string> {
  return {
    "compose.yaml": `# SnakeDen itself, at https://${address}
services:
  snakeden:
    image: ${image}
    restart: unless-stopped
    read_only: true
    security_opt: ["no-new-privileges=true"]
    tmpfs:
      - /tmp
    environment:
      TZ: \${TZ}
      DEN_URL: https://${address}
      DEN_PASSWORD: \${DEN_PASSWORD}
      DEN_SESSION_KEY: \${DEN_SESSION_KEY}
      GITHUB_REPO: ${repo}
      # This one can write. It stays here.
      GITHUB_TOKEN: \${GITHUB_TOKEN}
      # This one can only read. Every machine gets it.
      GITHUB_MACHINES_TOKEN: \${GITHUB_MACHINES_TOKEN}
    volumes:
      - \${APP_DATA}:/data
    networks: [den]
    labels:
      homepage.group: System
      homepage.name: SnakeDen
      homepage.icon: mdi-snake
      homepage.href: https://${address}
      homepage.description: All machines and apps

networks:
  # Only Traefik and SnakeDen are in here.
  den:
    external: true
`,
    "app.toml": `updates = "ask"  # A mistake here takes away the tool that repairs it.
owner = "1000:1000"
`,
    "traefik.yaml": `http:
  routers:
    snakeden:
      rule: Host(\`${address}\`)
      # Whoever gets in here controls every machine, so it stays inside your Tailscale network.
      middlewares:
        - tailnet-only
      service: snakeden
  services:
    snakeden:
      loadBalancer:
        servers:
          - url: http://snakeden:4400
`,
  };
}

const renovate = `${JSON.stringify(
  {
    $schema: "https://docs.renovatebot.com/renovate-schema.json",
    description:
      "Proposes new versions, one pull request for each app. SnakeDen merges them.",
    extends: ["config:recommended", "docker:pinDigests"],
    ignorePresets: ["group:monorepos", "group:recommended"],
    enabledManagers: ["docker-compose", "github-actions", "custom.regex"],
    automerge: false,
    separateMajorMinor: false,
    prHourlyLimit: 0,
    prConcurrentLimit: 0,
    customManagers: [
      {
        customType: "regex",
        description: "The version of the checks in checks.yaml",
        managerFilePatterns: ["/^\\.github/workflows/.+\\.yaml$/"],
        matchStrings: [
          "# renovate: datasource=(?<datasource>\\S+) depName=(?<depName>\\S+) currentValue=(?<currentValue>\\S+)\\s+\\w+: (?<currentDigest>[0-9a-f]{40})",
        ],
      },
    ],
    packageRules: [
      {
        description:
          "One pull request for each app, so that a version that fails can go back without the others.",
        matchManagers: ["docker-compose"],
        groupName: "{{packageFileDir}}",
        groupSlug: "{{replace '/' '-' packageFileDir}}",
      },
      {
        description:
          "Each build has a version such as 0.1.123, and also its commit as a tag, which this leaves out.",
        matchPackageNames: ["ghcr.io/juandelpueblo/snakeden"],
        allowedVersions: "/^0\\.1\\.\\d+$/",
      },
      {
        description:
          "Images that a machine builds itself. SnakeDen proposes their new versions.",
        matchPackageNames: ["local/**"],
        enabled: false,
      },
      {
        description: "Actions and the checks, together.",
        matchManagers: ["github-actions", "custom.regex"],
        groupName: "workflows",
        schedule: ["* 0-6 * * 1"],
      },
    ],
  },
  null,
  2,
)}\n`;

const workflowFile = (
  checks: string,
) => `# Finds mistakes before a machine does. SnakeDen waits for it before it merges a new version.
name: Checks

on:
  push:
    branches: [main]
  pull_request:

permissions:
  contents: read

jobs:
  config:
    name: Config
    runs-on: ubuntu-latest
    timeout-minutes: 10
    env:
      # renovate: datasource=git-refs depName=https://github.com/JuanDelPueblo/snakeden currentValue=main
      SNAKEDEN: ${checks}
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      - uses: oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6 # v2.2.0
        with:
          bun-version: 1.5.0
      - name: Get the checks
        run: |
          git init --quiet "$RUNNER_TEMP/snakeden"
          cd "$RUNNER_TEMP/snakeden"
          git fetch --quiet --depth 1 https://github.com/JuanDelPueblo/snakeden.git "$SNAKEDEN"
          git checkout --quiet FETCH_HEAD
          bun install --frozen-lockfile --ignore-scripts
      # Also refuses secrets that aren't encrypted.
      - name: Check machines, apps and secrets
        run: bun "$RUNNER_TEMP/snakeden/src/config/check.ts" .
`;
